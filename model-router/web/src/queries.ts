/** What the pages read from the Router, each under one key, so a second look at it is not a second read. */
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { DetailQuery, RequestQuery, RouterApi } from './api';
import { KEPT_DAYS } from './requests';

export function useUsageDetail(api: RouterApi, query: DetailQuery) {
  return useQuery({
    queryKey: ['router-usage', 'detail', query.from, query.to, query.app, query.model],
    queryFn: () => api.getUsageDetail(query),
  });
}

/** Every day the Router keeps, by the days of this browser. `now` is when the page asked for fresh numbers. */
export function useKeptUsage(api: RouterApi, now: number) {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  return useQuery({
    queryKey: ['router-usage', 'kept', timeZone, now],
    queryFn: () => api.getUsage(KEPT_DAYS, timeZone),
    placeholderData: keepPreviousData,
  });
}

/** The requests of a query, newest first, more of them each time the next page is asked for. */
export function useRequests(api: RouterApi, query: RequestQuery) {
  return useInfiniteQuery({
    queryKey: ['router-requests', query],
    queryFn: ({ pageParam }) => api.listRequests(query, pageParam),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_page_token || undefined,
    placeholderData: keepPreviousData,
  });
}
