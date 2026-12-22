/**
 * 请求's charts (docs/design.md "Requests"): every service over the day, the slowest, failed and latest requests, how
 * many there are a day, and how long each service usually takes. A click opens the service, the hour or the request.
 */
import { bars, clock, columns, monthDay, timeline, type Share } from '@ziyixi/ui-charts';
import { Chart, Figure, Panel } from '@ziyixi/ui-charts/react';
import { DateField, Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState, type ReactNode } from 'react';
import type { RequestsView } from '@ziyixi/proto/dashboard/ui/v1/requests_view_wire';
import type {
  Day,
  Request,
  ServiceSummary,
  SummarizeRequestsResponse,
} from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import type { Reg } from '../lib/registry';
import { distinct, requestName, serviceName, took, works } from '../lib/requests';
import { Empty } from './ui';

const HOUR_MS = 3_600_000;
const LANES = 9;
const LISTED = 7;
const DAYS = 30;

/** What a click opens: a piece of work, or a service, whole or in one hour. */
export type Opened =
  | { readonly trace: string; readonly start: string; readonly title: string }
  | { readonly service: string; readonly hour?: number };
export type Open = (opened: Opened) => void;

interface Shown {
  readonly reg: Reg;
  readonly view: RequestsView;
  readonly open: Open;
}

/** The hours of a summary: where each begins. */
export function hoursOf(summary: SummarizeRequestsResponse): number[] {
  const from = Date.parse(summary.start_time);
  const count = Math.ceil((Date.parse(summary.end_time) - from) / HOUR_MS);
  return Array.from({ length: count }, (_, hour) => from + hour * HOUR_MS);
}

function serviceLane(reg: Reg, service: ServiceSummary, hours: readonly number[], open: Open) {
  const name = serviceName(reg, service.service);
  const most = Math.max(1, ...service.hourly_counts);
  const runs = hours.flatMap((hour, index) => {
    const count = service.hourly_counts[index] ?? 0;
    const failed = service.hourly_failed_counts[index] ?? 0;
    if (count === 0) return [];
    const middle = hour + HOUR_MS / 2;
    const rows = [
      { name: '', value: `${count} 次` },
      ...(failed === 0 ? [] : [{ name: '失败', value: `${failed} 次`, colour: 'danger' as const }]),
    ];
    return [
      {
        from: middle,
        to: middle,
        size: 2.5 + 4.5 * Math.sqrt(count / most),
        colour: failed > 0 ? ('danger' as const) : (1 as const),
        shape: failed > 0 ? ('diamond' as const) : ('dot' as const),
        tip: { title: `${name} ${clock(hour)} 起一小时`, rows },
        pick: () => open({ service: service.service, hour }),
      },
    ];
  });
  return { name, runs, note: `${service.request_count} 次`, pick: () => open({ service: service.service }) };
}

export interface DayChoice {
  /** The browser's day (YYYY-MM-DD); '' for the last 24 hours. */
  readonly day: string;
  readonly choose: (day: string) => void;
}

/** The day the page shows, back to the oldest one kept. */
export function DayField({ day, choose, days }: DayChoice & { days: readonly Day[] }) {
  const oldest = days.at(-1)?.day;
  return (
    <DateField
      label="看哪一天"
      value={day}
      onChange={choose}
      placeholder="最近 24 小时"
      clearable
      {...(oldest === undefined ? {} : { min: oldest })}
    />
  );
}

export function ServicesPanel({ reg, view, open, aside }: Shown & { aside: ReactNode }) {
  const { summary } = view;
  const drawing = useMemo(() => {
    const hours = hoursOf(summary);
    const inHour = (of: 'hourly_counts' | 'hourly_failed_counts') =>
      hours.map((_, hour) => summary.services.reduce((sum, service) => sum + (service[of][hour] ?? 0), 0));
    return timeline({
      label: '每个服务每小时跑了多少次',
      from: Date.parse(summary.start_time),
      to: Date.parse(summary.end_time),
      laneHeight: 21,
      lines: {
        at: hours.map((hour) => hour + HOUR_MS / 2),
        height: 80,
        series: [
          { name: '一共', values: inHour('hourly_counts'), colour: 1, area: true },
          { name: '失败', values: inHour('hourly_failed_counts'), colour: 'danger' },
        ],
      },
      lanes: summary.services.slice(0, LANES).map((service) => serviceLane(reg, service, hours, open)),
    });
  }, [reg, summary, open]);
  const left = summary.services.length - LANES;
  return (
    <Panel
      title="每个服务每小时跑了多少次"
      note={`点越大次数越多，红色菱形是那个小时有失败${left > 0 ? `；另有 ${left} 个服务跑得更少，没画` : ''}`}
      span={8}
      aside={aside}
    >
      {summary.services.length === 0 ? <Empty>这段时间没有记录。</Empty> : <Chart drawing={drawing} />}
    </Panel>
  );
}

// ---- the list -------------------------------------------------------------------------------------------------

type ListChoice = 'slowest' | 'failed' | 'latest';
const LISTS = [
  { value: 'slowest', label: '最慢' },
  { value: 'failed', label: '失败' },
  { value: 'latest', label: '最近' },
] as const;
const LIST_NOTES: Readonly<Record<ListChoice, string>> = {
  slowest: '点开看时间花在哪',
  failed: '点开看停在哪一步',
  latest: '一行是一件事，从第一步到最后一步',
};

export function requestShare(reg: Reg, request: Request, open: Open): Share {
  const name = `${serviceName(reg, request.service)}：${requestName(request)}`;
  return {
    name,
    value: request.duration_ms,
    text: took(request.duration_ms),
    sub: clock(Date.parse(request.start_time)),
    ...(request.failed ? { colour: 'danger' as const } : {}),
    ...(request.failed_call_count === 0
      ? {}
      : { rows: [{ name: '里面失败的调用', value: `${request.failed_call_count} 次` }] }),
    pick: () => open({ trace: request.trace_id, start: request.start_time, title: name }),
  };
}

function listShares(reg: Reg, view: RequestsView, choice: ListChoice, open: Open): Share[] {
  if (choice !== 'latest')
    return distinct(view[choice].requests)
      .slice(0, LISTED)
      .map((request) => requestShare(reg, request, open));
  return works(view.steps.requests)
    .slice(0, LISTED)
    .map(({ first, ms, steps, failed }) => ({
      ...requestShare(reg, first, open),
      value: ms,
      text: took(ms),
      sub: `${clock(Date.parse(first.start_time))}，${steps} 步`,
      ...(failed ? { colour: 'danger' as const } : {}),
    }));
}

export function ListPanel({ reg, view, open }: Shown) {
  const [choice, setChoice] = useState<ListChoice>('slowest');
  const parts = useMemo(() => listShares(reg, view, choice, open), [reg, view, choice, open]);
  const drawing = useMemo(() => bars({ label: '请求', parts }), [parts]);
  return (
    <Panel
      title="一个个看"
      note={LIST_NOTES[choice]}
      span={4}
      aside={<Segmented label="看哪些请求" options={LISTS} value={choice} onChange={setChoice} size="s" />}
    >
      {parts.length === 0 ? <Empty>{choice === 'failed' ? '没有失败的。' : '没有记录。'}</Empty> : null}
      {parts.length === 0 ? null : <Chart drawing={drawing} />}
    </Panel>
  );
}

// ---- the small row --------------------------------------------------------------------------------------------

/** The archived days, which are UTC days; the current one is not counted yet. */
export function DaysPanel({ days, day, choose }: DayChoice & { days: readonly Day[] }) {
  const counted = useMemo(
    () =>
      days
        .filter(({ archived }) => archived)
        .slice(0, DAYS)
        .toReversed(),
    [days],
  );
  const selected = counted.findIndex((each) => each.day === day);
  const drawing = useMemo(
    () =>
      columns({
        label: '每天多少次请求',
        at: counted.map((each) => monthDay(new Date(`${each.day}T12:00:00`).getTime())),
        series: [
          {
            name: '成功',
            values: counted.map((each) => (each.request_count ?? 0) - (each.failed_count ?? 0)),
            colour: 1,
          },
          { name: '失败', values: counted.map((each) => each.failed_count ?? 0), colour: 'danger' },
        ],
        height: 104,
        axis: false,
        every: 7,
        ...(selected === -1 ? {} : { selected }),
        pick: (index) => choose(counted[index]?.day ?? ''),
      }),
    [counted, selected, choose],
  );
  const oldest = days.at(-1);
  return (
    <Figure
      title="每天多少次"
      number={(counted.at(-1)?.request_count ?? 0).toLocaleString('en-US')}
      unit="次，最近归档的一天"
      sub={oldest === undefined ? '还没有归档' : `留着 ${days.length} 天，最早 ${oldest.day}，点一天就看那天`}
      span={4}
    >
      {counted.length === 0 ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

export function DurationsPanel({ reg, view, open }: Shown) {
  const drawing = useMemo(() => {
    const services = view.summary.services.toSorted((a, b) => b.p95_ms - a.p95_ms).slice(0, 8);
    return bars({
      label: '每个服务通常多久',
      columns: 2,
      parts: services.map((service) => ({
        name: serviceName(reg, service.service),
        value: service.p95_ms,
        text: took(service.median_ms),
        sub: `慢的 ${took(service.p95_ms)}`,
        rows: [{ name: '最长', value: took(service.max_ms) }],
        pick: () => open({ service: service.service }),
      })),
    });
  }, [reg, view, open]);
  return (
    <Panel title="每个服务通常多久" note="一半在这个时间里做完；慢的是 100 次里第 95 次" span={8}>
      <Chart drawing={drawing} />
    </Panel>
  );
}
