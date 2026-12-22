import { dayBins, hourBins, type HistoryBins, type SeriesName, type Span } from '@ziyixi/ui-charts';
import { quoteLiteral } from '@ziyixi/proto/filter';
import { Delivery_State, type Delivery } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type {
  SummarizeDeliveriesResponse,
  SummarizeMessagesResponse,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { api, timeOf } from '../api/client';
import { browserZone } from './attemptWindow';

/** The records of a list by day: how many letters came, and how the deliveries of each day stand now. */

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

const LETTERS: readonly SeriesName[] = [{ name: '来信', colour: 1 }];

const startOf = (answer: SummarizeMessagesResponse | SummarizeDeliveriesResponse | undefined) => {
  const start = timeOf(answer?.startTime);
  return start === null ? null : Date.parse(start);
};

export function letterBins(answer: SummarizeMessagesResponse | undefined, now: number): HistoryBins {
  const days = (answer?.days ?? []).map(({ day, messageCount }) => ({ day, values: [messageCount] }));
  return dayBins({ start: startOf(answer), now, days, series: LETTERS });
}

export function letterHours(span: Span, times: readonly number[]): HistoryBins {
  return hourBins(
    span,
    LETTERS,
    times.map((at) => [at, 0]),
  );
}

/** How a delivery stands, as the chart counts it: SummarizeDeliveries' four groups in display order. */
export const DELIVERY_SERIES = [
  { name: '已交付', colour: 1 },
  { name: '还在等', colour: 'warn' },
  { name: '已停止', colour: 'danger' },
  { name: '已取消', colour: 'neutral' },
] as const satisfies readonly SeriesName[];

export function deliveryBins(answer: SummarizeDeliveriesResponse | undefined, now: number): HistoryBins {
  const days = (answer?.days ?? []).map((each) => ({
    day: each.day,
    values: [each.deliveredCount, each.waitingCount, each.failedCount, each.cancelledCount],
  }));
  return dayBins({ start: startOf(answer), now, days, series: DELIVERY_SERIES });
}

/** The place in DELIVERY_SERIES of a delivery's state. */
function seriesOf({ state }: Delivery): number {
  if (state === Delivery_State.DELIVERED) return 0;
  if (state === Delivery_State.FAILED) return 2;
  return state === Delivery_State.CANCELLED ? 3 : 1;
}

export function deliveryHours(span: Span, items: readonly Delivery[]): HistoryBins {
  return hourBins(
    span,
    DELIVERY_SERIES,
    items.map((item) => [Date.parse(timeOf(item.createTime) ?? ''), seriesOf(item)]),
  );
}
