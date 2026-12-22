import { useCallback, useMemo, useState } from 'react';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import type { AttemptResult, Delivery } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { binTotals, rangeSpan, type Span } from '@ziyixi/ui-charts';
import { Board, DayHistory, DayRecords, Facts, Panel } from '@ziyixi/ui-charts/react';
import { Select } from '@ziyixi/ui-kit';
import { api } from '../api/client';
import { resultLabel, resultOf, resultRestriction } from '../components/attemptResults';
import {
  DELIVERY_SERIES,
  deliveryBins,
  deliveryDaysQuery,
  deliveryHours,
  deliveryHoursQuery,
  within,
} from '../components/days';
import { deliveryRows } from '../components/deliveryRows';
import { Button, Empty, ErrorState, formatInstant, Loading } from '../components/UI';
import { DeliveryDetail } from './deliveryDetail';

/** The delivery states the list can be narrowed to ('' is every state). */
const STATES = [
  { value: '', label: '全部状态' },
  { value: 'waiting', label: '还在等' },
  { value: 'failed', label: '已停止' },
  { value: 'delivered', label: '已交付' },
  { value: 'cancelled', label: '已取消' },
];

const NO_DELIVERIES: readonly Delivery[] = [];

/**
 * What 投递概览 opens here: the deliveries with an attempt of one result that ended in [from, to). The two are exact UTC
 * instants in the address; the page words them in the browser's zone.
 */
interface Drilldown {
  readonly result: AttemptResult;
  readonly from: string;
  readonly to: string;
}

/** The page's place in its address: the time, the state, the open delivery, or a cell of 投递概览. */
function usePlace() {
  const [params, setParams] = useSearchParams();
  const [now] = useState(() => Date.now());
  const range = params.get('range') ?? '30d';
  const span = useMemo(() => rangeSpan(range, now), [range, now]);
  const [result, from, to] = [resultOf(params.get('attempt_result') ?? ''), params.get('from'), params.get('to')];
  const drilldown: Drilldown | null = result !== null && from && to ? { result, from, to } : null;
  const set = useCallback(
    (key: string, value: string, replace = false) =>
      setParams(
        (before) => {
          const next = new URLSearchParams(before);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace },
      ),
    [setParams],
  );
  return {
    now,
    range,
    span,
    drilldown,
    state: params.get('status') ?? '',
    opened: params.get('open'),
    search: params.size === 0 ? '' : `?${params.toString()}`,
    setRange: useCallback((next: string) => set('range', next), [set]),
    setState: (next: string) => set('status', next),
    open: useCallback((id: string) => set('open', id), [set]),
    close: () => set('open', '', true),
  };
}
type Place = ReturnType<typeof usePlace>;

/** ListDeliveries' filter (mail_hero_ui_service.proto). */
function filterText({ drilldown, state, span }: Place): string {
  if (drilldown !== null) {
    const { result, from, to } = drilldown;
    return [resultRestriction(result), `attempt_finish_time >= "${from}"`, `attempt_finish_time < "${to}"`].join(
      ' AND ',
    );
  }
  // Three stored states are one choice, as in the overview's count and the chart: not sent, being sent, to be tried again.
  const narrowed = state === 'waiting' ? 'waiting = true' : state && `state = ${state.toUpperCase()}`;
  return [narrowed, ...within('create_time', span)].filter(Boolean).join(' AND ');
}

function useDeliveries(filter: string) {
  const list = useInfiniteQuery({
    queryKey: ['deliveries', 'list', filter],
    queryFn: ({ pageParam }) => api.listDeliveries({ filter, pageToken: pageParam, pageSize: 100 }),
    initialPageParam: '',
    getNextPageParam: (page) => page.nextPageToken || undefined,
    placeholderData: keepPreviousData,
  });
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.deliveries) ?? NO_DELIVERIES, [list.data]);
  return { list, items };
}
type Deliveries = ReturnType<typeof useDeliveries>;

/** How many each day and what became of them, whatever state the list below is narrowed to. */
function useDays({ now, span }: Place) {
  const days = useQuery(deliveryDaysQuery());
  const { data: ofHours } = useQuery(deliveryHoursQuery(span));
  const bins = useMemo(() => deliveryBins(days.data, now), [days.data, now]);
  const hours = useMemo(
    () => (ofHours === undefined || span === null ? null : deliveryHours(ofHours, span)),
    [ofHours, span],
  );
  return { days, bins, hours, totals: days.isSuccess ? binTotals(hours ?? bins, span) : null };
}

function DeliveryFacts({ totals }: { totals: readonly number[] }) {
  const all = totals.reduce((sum, count) => sum + count, 0);
  const times = (count: number) => `${count.toLocaleString('zh-CN')} 次`;
  const kinds = DELIVERY_SERIES.map(({ name }, index) => ({ name, count: totals[index] ?? 0 }));
  return (
    <Facts
      items={[
        { name: '这段时间', value: times(all) },
        ...kinds.filter(({ count }) => count > 0).map(({ name, count }) => ({ name, value: times(count) })),
      ]}
    />
  );
}

/** The cell of 投递概览 whose deliveries these are. */
function DrilldownNote({ drilldown: { result, from, to } }: { drilldown: Drilldown }) {
  return (
    <p className="delivery-drilldown">
      <b>有一次尝试是“{resultLabel(result)}”的投递</b>
      <span>
        尝试结束在 {formatInstant(from)} 到 {formatInstant(to)}；试过几次的只列一行，所以会比图上的次数少。
      </span>
      <Link className="text-link" to="/deliveries">
        看全部记录
      </Link>
      <Link className="text-link" to="/dashboard">
        回投递概览
      </Link>
    </p>
  );
}

function NoDeliveries({ place }: { place: Place }) {
  const { drilldown, state, span, setState, setRange } = place;
  if (drilldown !== null) return <Empty title="没有投递记录" detail="这一格里的投递已经清理掉了。" />;
  if (span !== null)
    return (
      <Empty
        title={state === '' ? '这段时间没有投递' : '这段时间没有这个状态的投递'}
        detail={state === '' ? '换一段时间看看。' : '换一段时间，或看全部状态。'}
        action={
          <Button variant="secondary" onClick={() => setRange('all')}>
            看全部时间
          </Button>
        }
      />
    );
  if (state !== '')
    return (
      <Empty
        title="没有这个状态的投递"
        action={
          <Button variant="secondary" onClick={() => setState('')}>
            看全部状态
          </Button>
        }
      />
    );
  return <Empty title="还没有投递" detail="信发到 Webhook 目标以后，每一次都会记在这里。" />;
}

/** The deliveries by day, one line each; mounted anew for every filter, so it begins at the newest again. */
function DeliveryList({ place, deliveries: { list, items } }: { place: Place; deliveries: Deliveries }) {
  const { open } = place;
  if (list.isPending) return <Loading label="正在读取投递记录…" />;
  if (list.isError) return <ErrorState error={list.error} retry={() => void list.refetch()} />;
  if (items.length === 0) return <NoDeliveries place={place} />;
  return (
    <DayRecords
      label="每一次投递"
      figures={['用时', '尝试']}
      items={items}
      groups={(shown) => deliveryRows(shown, open)}
      unit="次"
      onMore={list.hasNextPage ? () => void list.fetchNextPage() : undefined}
    />
  );
}

const spanKey = (span: Span | null) => span?.join('-') ?? 'all';

export default function DeliveriesPage() {
  const place = usePlace();
  const { drilldown, state, span, opened, search } = place;
  const filter = filterText(place);
  const deliveries = useDeliveries(filter);
  const { days, bins, hours, totals } = useDays(place);
  return (
    <>
      <h1 className="pc-visually-hidden">投递记录</h1>
      {drilldown === null && totals !== null && <DeliveryFacts totals={totals} />}
      <Board>
        {drilldown === null ? (
          <DayHistory
            title="每天的投递"
            range={place.range}
            span={span}
            now={place.now}
            height={150}
            onRange={place.setRange}
            failed={days.isError ? <ErrorState error={days.error} retry={() => void days.refetch()} /> : null}
            bins={bins}
            hours={hours}
          />
        ) : (
          <DrilldownNote drilldown={drilldown} />
        )}
        <Panel
          title="每一次"
          note="已交付是目标已经接手，不表示它后面的事都办完了"
          aside={
            drilldown === null && (
              <Select<string> label="筛选投递状态" size="s" value={state} options={STATES} onChange={place.setState} />
            )
          }
        >
          <DeliveryList key={`${state} ${spanKey(span)}`} place={place} deliveries={deliveries} />
        </Panel>
      </Board>
      {opened !== null && <DeliveryDetail id={opened} search={search} onClose={place.close} />}
    </>
  );
}
