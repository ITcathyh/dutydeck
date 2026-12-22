import { queryOptions } from '@tanstack/react-query';
import { nodesApi } from '../api';
import { queryKeys } from './keys';

export const nodesQuery = () => queryOptions({
  queryKey: queryKeys.nodes(),
  queryFn: nodesApi.overview,
  refetchInterval: 5_000,
  retry: false
});
