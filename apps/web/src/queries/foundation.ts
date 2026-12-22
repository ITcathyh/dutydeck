import { queryOptions } from '@tanstack/react-query';
import { api, foundationApi } from '../api';
import { queryKeys } from './keys';

export const systemCapabilitiesQuery = () => queryOptions({
  queryKey: queryKeys.systemCapabilities(),
  queryFn: api.systemCapabilities,
  staleTime: 0
});

export const authStatusQuery = () => queryOptions({
  queryKey: queryKeys.authStatus(),
  queryFn: api.authStatus,
  staleTime: Infinity,
  retry: false
});

export const instancesQuery = () => queryOptions({
  queryKey: queryKeys.instances(),
  queryFn: api.instances,
  staleTime: Infinity,
  // 同机实例是静态配置；接入了其他机器时才需要跟踪它们是否在线。
  refetchInterval: query => query.state.data?.instances?.some(item => item.kind === 'node') ? 5_000 : false,
  retry: false
});

export const foundationCapabilitiesQuery = () => queryOptions({
  queryKey: queryKeys.foundationCapabilities(),
  queryFn: foundationApi.capabilities,
  retry: false
});

export const groupMatrixQuery = () => queryOptions({
  queryKey: queryKeys.groupMatrix(),
  queryFn: foundationApi.groupMatrix,
  retry: false
});

export const secretRefsQuery = () => queryOptions({
  queryKey: queryKeys.secretRefs(),
  queryFn: foundationApi.secretRefs,
  retry: false
});
