import { keepPreviousData, skipToken, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { MailEvent_State } from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import { isShort, type Span } from '@ziyixi/ui-charts';
import { useRef } from 'react';
import { todofy } from './client';
import { iso, mailEventName, type MailEvent } from './types';

/** The service status is an aggregate: every screen shares one cached copy refreshed every five minutes. */
export const OVERVIEW_INTERVAL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 100;

export const keys = {
  overview: ['overview'] as const,
  events: ['events'] as const,
  eventList: (filter: string) => ['events', 'list', filter] as const,
  eventDays: (timeZone: string) => ['events', 'days', timeZone] as const,
  eventHours: (span: Span | null) => ['events', 'hours', span] as const,
  event: (id: string) => ['event', id] as const,
  legacyText: (name: string) => ['legacy-text', name] as const,
  reports: ['reports'] as const,
  setup: ['setup'] as const,
  dailyMetrics: (days: number) => ['metrics', 'daily', days] as const,
};

export function useOverview() {
  return useQuery({
    queryKey: keys.overview,
    queryFn: () => todofy.getServiceStatus({ name: 'serviceStatus' }),
    staleTime: OVERVIEW_INTERVAL_MS,
    refetchInterval: OVERVIEW_INTERVAL_MS,
    refetchOnWindowFocus: false,
  });
}

/** The events a filter matches (lib/events.ts), a page at a time; the last ones stay while the next filter is read. */
export function useEventList(filter: string) {
  return useInfiniteQuery({
    queryKey: keys.eventList(filter),
    queryFn: ({ pageParam }) => todofy.listMailEvents({ pageSize: PAGE_SIZE, pageToken: pageParam, filter }),
    initialPageParam: '',
    getNextPageParam: (page) => page.nextPageToken || undefined,
    placeholderData: keepPreviousData,
  });
}

/** How many events each of the browser's days received, by how they stand now. */
export function useEventDays() {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return useQuery({
    queryKey: keys.eventDays(timeZone),
    queryFn: () => todofy.summarizeMailEvents({ timeZone }),
    staleTime: 60_000,
  });
}

/** How many events each hour of a short stretch received, by how they stand now. */
export function useEventHours(span: Span | null) {
  return useQuery({
    queryKey: keys.eventHours(span),
    queryFn: isShort(span)
      ? () =>
          todofy.summarizeMailEvents({
            hoursStartTime: timestampFromMs(span[0]),
            hoursEndTime: timestampFromMs(span[1]),
          })
      : skipToken,
    staleTime: 60_000,
  });
}

/**
 * Poll an event only while the Worker is about to move it: a summary in flight, or a next step
 * due within a minute or overdue by at most EVENT_POLL_GRACE_MS (a healthy Worker takes a due row
 * within seconds). A row that stays overdue is held by a switch, a Gemini outage or a backlog,
 * and polling it every 3 s would only spend the Free plan's shared request quota; the same goes
 * for any row that has not changed for EVENT_POLL_MAX_MS. Focus or a manual refresh picks it up.
 */
export const EVENT_POLL_MS = 3000;
const EVENT_POLL_HORIZON_MS = 60_000;
export const EVENT_POLL_GRACE_MS = 2 * 60_000;
export const EVENT_POLL_MAX_MS = 5 * 60_000;
const IN_FLIGHT: ReadonlySet<MailEvent_State> = new Set([MailEvent_State.SUMMARIZING]);

export function eventPollInterval(
  event: MailEvent | undefined,
  now: number = Date.now(),
  unchangedSince: number = now,
): number | false {
  if (!event || now - unchangedSince > EVENT_POLL_MAX_MS) return false;
  if (IN_FLIGHT.has(event.state)) return EVENT_POLL_MS;
  const next = iso(event.nextAttemptTime);
  if (next === null) return false;
  const untilDue = Date.parse(next) - now;
  return untilDue <= EVENT_POLL_HORIZON_MS && untilDue >= -EVENT_POLL_GRACE_MS ? EVENT_POLL_MS : false;
}

export function useEvent(id: string) {
  // When the shown etag first appeared; polling stops once it has not changed for a while.
  const seen = useRef<{ id: string; etag: string; since: number } | null>(null);
  return useQuery({
    queryKey: keys.event(id),
    queryFn: () => todofy.getMailEvent({ name: mailEventName(id) }),
    refetchInterval: (query) => {
      const event = query.state.data;
      const now = Date.now();
      if (event && (seen.current?.id !== id || seen.current.etag !== event.etag)) {
        seen.current = { id, etag: event.etag, since: now };
      }
      return eventPollInterval(event, now, seen.current?.since ?? now);
    },
  });
}

/** A legacy text by its resource name (MailEvent.legacy_text), fetched only once the owner opens it. */
export function useLegacyText(name: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.legacyText(name),
    queryFn: () => todofy.getLegacyText({ name }),
    enabled,
    staleTime: Infinity,
  });
}

export function useReports() {
  return useQuery({ queryKey: keys.reports, queryFn: () => todofy.getLatestReports({ name: 'latestReports' }) });
}

/** Daily metrics change once a day (written a few minutes after UTC midnight). */
export const METRICS_DAYS = 30;
const DAILY_METRICS_STALE_MS = 60 * 60 * 1000;

/** The last `days` finished UTC days, oldest first (ListMetricDays answers the newest first). */
export function useDailyMetrics(days: number = METRICS_DAYS) {
  return useQuery({
    queryKey: keys.dailyMetrics(days),
    queryFn: async () => (await todofy.listMetricDays({ pageSize: days })).metricDays.toReversed(),
    staleTime: DAILY_METRICS_STALE_MS,
    refetchOnWindowFocus: false,
  });
}

export function useSetup() {
  return useQuery({
    queryKey: keys.setup,
    queryFn: () => todofy.getIntegration({ name: 'integration' }),
    staleTime: Infinity,
  });
}
