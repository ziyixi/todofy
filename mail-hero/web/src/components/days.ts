import { queryOptions, skipToken } from '@tanstack/react-query';
import { dayBins, hourBins, isShort, type HistoryBins, type SeriesName, type Span } from '@ziyixi/ui-charts';
import { quoteLiteral } from '@ziyixi/proto/filter';
import type { DeliveryDay, DeliveryHour } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type {
  SummarizeDeliveriesResponse,
  SummarizeMessagesResponse,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import type { Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { api, timeOf, timestamp } from '../api/client';
import { browserZone } from './attemptWindow';

/** The records of a list by day, or by the hour: how many letters came, and how the deliveries stand now. */

/** A list's restrictions on `field` for the time it reads; none for all of it. */
export function within(field: string, span: Span | null): readonly string[] {
  if (span === null) return [];
  const [from, to] = span.map((ms) => quoteLiteral(new Date(ms).toISOString()));
  return [`${field} >= ${from}`, `${field} < ${to}`];
}

/** A chart stays while the next filter's counts are read. */
const common = { staleTime: 60_000, placeholderData: <T>(before: T) => before };

/** The letters of each day under the inbox's filter without its time. */
export const messageDaysQuery = (filter: string) => {
  const timeZone = browserZone() ?? 'UTC';
  return {
    ...common,
    queryKey: ['message-days', filter, timeZone],
    queryFn: () => api.summarizeMessages({ filter, timeZone }),
  };
};

/** The deliveries of each day by the state they are in now. */
export const deliveryDaysQuery = () => {
  const timeZone = browserZone() ?? 'UTC';
  return {
    ...common,
    queryKey: ['deliveries', 'days', timeZone],
    queryFn: () => api.summarizeDeliveries({ timeZone }),
  };
};

/** The hours of `span`, as a summary is asked for them. */
const hoursOf = ([from, to]: Span) => ({
  hoursStartTime: timestamp(new Date(from).toISOString()),
  hoursEndTime: timestamp(new Date(to).toISOString()),
});

/** The letters of each hour of a short stretch, under the same filter as its days. */
export const messageHoursQuery = (filter: string, span: Span | null) =>
  queryOptions({
    staleTime: common.staleTime,
    queryKey: ['message-days', 'hours', filter, span],
    queryFn: isShort(span) ? () => api.summarizeMessages({ filter, ...hoursOf(span) }) : skipToken,
  });

/** The deliveries of each hour of a short stretch by the state they are in now. */
export const deliveryHoursQuery = (span: Span | null) =>
  queryOptions({
    staleTime: common.staleTime,
    queryKey: ['deliveries', 'hours', span],
    queryFn: isShort(span) ? () => api.summarizeDeliveries(hoursOf(span)) : skipToken,
  });

const LETTERS: readonly SeriesName[] = [{ name: '来信', colour: 1 }];

const msOf = (time: Timestamp | undefined) => {
  const text = timeOf(time);
  return text === null ? null : Date.parse(text);
};

export function letterBins(answer: SummarizeMessagesResponse | undefined, now: number): HistoryBins {
  const days = (answer?.days ?? []).map(({ day, messageCount }) => ({ day, values: [messageCount] }));
  return dayBins({ start: msOf(answer?.startTime), now, days, series: LETTERS });
}

export function letterHours(answer: SummarizeMessagesResponse, span: Span): HistoryBins {
  const hours = answer.hours.map((each) => ({ at: msOf(each.startTime) ?? 0, values: [each.messageCount] }));
  return hourBins(span, LETTERS, hours);
}

/** How a delivery stands, as the chart counts it: SummarizeDeliveries' four groups in display order. */
export const DELIVERY_SERIES = [
  { name: '已交付', colour: 1 },
  { name: '还在等', colour: 'warn' },
  { name: '已停止', colour: 'danger' },
  { name: '已取消', colour: 'neutral' },
] as const satisfies readonly SeriesName[];

const standing = (counts: DeliveryDay | DeliveryHour) => [
  counts.deliveredCount,
  counts.waitingCount,
  counts.failedCount,
  counts.cancelledCount,
];

export function deliveryBins(answer: SummarizeDeliveriesResponse | undefined, now: number): HistoryBins {
  const days = (answer?.days ?? []).map((each) => ({ day: each.day, values: standing(each) }));
  return dayBins({ start: msOf(answer?.startTime), now, days, series: DELIVERY_SERIES });
}

export function deliveryHours(answer: SummarizeDeliveriesResponse, span: Span): HistoryBins {
  const hours = answer.hours.map((each) => ({ at: msOf(each.startTime) ?? 0, values: standing(each) }));
  return hourBins(span, DELIVERY_SERIES, hours);
}
