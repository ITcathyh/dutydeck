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
