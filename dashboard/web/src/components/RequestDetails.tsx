/** What 请求 opens: one piece of work on a time axis, or one service, whole or in one hour. */
import { bars, clock, columns, monthDay, split, timeline, type Drawing, type TimelineRun } from '@ziyixi/ui-charts';
import { Chart, Detail, Legend } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState, type ReactNode } from 'react';
import type { RequestsView } from '@ziyixi/proto/dashboard/ui/v1/requests_view_wire';
import type { ServiceSummary, Span, Step } from '@ziyixi/proto/traces/query/v1/traces_query_service_wire';
import { toApiError } from '../api/client';
import { useRequests, useRequestTrace } from '../api/queries';
import type { Reg } from '../lib/registry';
import {
  countSteps,
  distinct,
  hourOf,
  isOutside,
  lanesOf,
  lengthOf,
  providerName,
  serviceName,
  spanName,
  telling,
  timeSpent,
  took,
  type Lane,
} from '../lib/requests';
import { DetailRows } from './DetailRows';
import { hoursOf, requestShare, type Open, type Opened } from './RequestCharts';

const LINES = 40;
const LISTED = 10;
const KIND_COLOURS = { own: 1, outside: 3, wait: 'neutral' } as const;

// ---- one piece of work ----------------------------------------------------------------------------------------

type HowChoice = 'services' | 'steps';
const HOW = [
  { value: 'services', label: '按服务' },
  { value: 'steps', label: '每一步' },
] as const;

/** The HTTP status a call was answered with; empty when it is not one or got no answer. */
const statusOf = ({ http_status }: Span): string =>
  http_status === undefined || http_status === 0 ? '' : String(http_status);

const LANE_COLOURS = [
  { name: '服务在做', colour: 1 },
  { name: '等外面的服务', colour: 3 },
  { name: '排队等', colour: 'neutral' },
  { name: '失败', colour: 'danger' },
] as const;

function failedRow(reg: Reg, span: Span, index: number): readonly [string, string] {
  const status = statusOf(span);
  return [
    `${index + 1}. ${serviceName(reg, span.service)}：${spanName(span)}`,
    status === '' ? '失败' : `失败，回答 ${status}`,
  ];
}

function laneDrawing(reg: Reg, lanes: readonly Lane[], length: number): Drawing {
  const nameOf = (lane: Lane) => (lane.outside ? providerName(lane.name) : serviceName(reg, lane.name));
  return timeline({
    label: '这件事经过了哪些服务',
    from: 0,
    to: length,
    axis: 'number',
    tick: took,
    laneHeight: 38,
    zoom: true,
    lanes: lanes.map((lane) => ({
      name: nameOf(lane),
      runs: lane.pieces.map((piece): TimelineRun => ({
        from: piece.from,
        to: Math.max(piece.to, piece.from + length / 1000),
        colour: piece.failed ? 'danger' : KIND_COLOURS[piece.kind],
        tip: {
          title: nameOf(lane),
          rows: [{ name: piece.words, value: took(piece.to - piece.from) }],
          note: `${piece.failed ? '失败，' : ''}第 ${took(piece.from)}开始`,
        },
      })),
    })),
  });
}

function stepDrawing(steps: readonly Step[], length: number, reg: Reg): { drawing: Drawing; hidden: number } {
  const { shown, hidden } = telling(steps, LINES);
  const drawing = timeline({
    label: '这件事的每一步',
    from: 0,
    to: length,
    axis: 'number',
    tick: took,
    laneHeight: 22,
    zoom: true,
    lanes: shown.map(({ span, within }) => {
      const words = spanName(span, within);
      const where = serviceName(reg, span.service);
      return {
        name: `${'　'.repeat(Math.min(span.depth, 4))}${within || isOutside(span) ? words : `${where}：${words}`}`,
        note: took(span.duration_ms),
        runs: [
          {
            from: span.start_ms,
            to: span.start_ms + Math.max(span.duration_ms, length / 1000),
            colour: span.failed ? 'danger' : isOutside(span) ? 3 : 1,
            tip: {
              title: `${where}：${words}`,
              rows: [
                { name: '用了', value: took(span.duration_ms) },
                ...(statusOf(span) === '' ? [] : [{ name: '回答', value: statusOf(span) }]),
              ],
              ...(span.failed ? { note: '失败' } : {}),
            },
          },
        ],
      };
    }),
  });
  return { drawing, hidden };
}

/** Where the time went, as one bar and the words of its parts. */
function spentParts(steps: readonly Step[]) {
  const { wait, own, outside } = timeSpent(steps);
  const all = Math.max(1, wait + own + outside);
  const part = (name: string, value: number, colour: 1 | 3 | 'neutral') => ({
    name,
    value,
    colour,
    text: `${took(value)}（${Math.round((value / all) * 100)}%）`,
  });
  return [
    part('排队等', wait, 'neutral'),
    part('我们自己的代码、数据库和网络', own, 1),
    part('等外面的服务回答', outside, 3),
  ].filter(({ value }) => value > 0);
}

function TraceBody({ reg, steps, cut }: { reg: Reg; steps: readonly Step[]; cut: boolean }) {
  const [how, setHow] = useState<HowChoice>('services');
  const length = Math.max(1, lengthOf(steps));
  const lanes = useMemo(() => lanesOf(steps), [steps]);
  const byStep = useMemo(() => stepDrawing(steps, length, reg), [steps, length, reg]);
  const drawing = useMemo(() => laneDrawing(reg, lanes, length), [reg, lanes, length]);
  const spent = useMemo(() => spentParts(steps), [steps]);
  const bar = useMemo(() => split({ label: '时间花在哪', parts: spent }), [spent]);
  const failed = steps.flatMap(({ spans }) => spans.filter((span) => span.failed));
  const own = lanes.filter(({ outside }) => !outside).length;
  return (
    <>
      <div className="request-head">
        <p className="pc-detail-lead">
          {took(length)}走完，{countSteps(steps)} 步，经过 {own} 个服务
          {lanes.length > own ? '和外面的服务' : ''}，{failed.length === 0 ? '全部成功' : `${failed.length} 处失败`}。
        </p>
        <Segmented label="怎么看" options={HOW} value={how} onChange={setHow} size="s" />
      </div>
      <Chart key={how} drawing={how === 'services' ? drawing : byStep.drawing} />
      {how === 'services' ? (
        <Legend items={LANE_COLOURS.filter(({ colour }) => colour !== 'danger' || failed.length > 0)} />
      ) : null}
      {how === 'steps' && byStep.hidden > 0 ? (
        <p className="pc-detail-lead">另有 {byStep.hidden} 个很短的调用没画。</p>
      ) : null}
      {cut ? <p className="pc-detail-lead">这件事太长，只读到前面一部分。</p> : null}
      <section>
        <h3>时间花在哪</h3>
        <Chart drawing={bar} />
        <Legend items={spent.map(({ name, text, colour }) => ({ name: `${name} ${text}`, colour }))} />
      </section>
      {failed.length === 0 ? null : (
        <section>
          <h3>失败在哪</h3>
          <DetailRows items={failed.slice(0, LISTED).map((span, index) => failedRow(reg, span, index))} />
        </section>
      )}
    </>
  );
}

function Waiting({ error, what }: { error: unknown; what: string }) {
  if (error !== null) return <p className="pc-detail-lead">读不到：{toApiError(error).message}</p>;
  return (
    <p className="pc-detail-lead" role="status">
      {what}
    </p>
  );
}

function TraceDetail({ reg, trace, start }: { reg: Reg; trace: string; start: string }) {
  const query = useRequestTrace(trace, start);
  if (query.data === undefined) return <Waiting error={query.error} what="正在把每一步拼起来…" />;
  const { steps, cut } = query.data.work;
  return <TraceBody reg={reg} steps={steps} cut={cut} />;
}

// ---- one service ----------------------------------------------------------------------------------------------

function hourColumns(service: ServiceSummary, hours: readonly number[], hour: number | undefined, open: Open): Drawing {
  const ok = service.hourly_counts.map((count, index) => count - (service.hourly_failed_counts[index] ?? 0));
  return columns({
    label: '每小时多少次',
    at: hours.map((each) => clock(each).slice(0, 2)),
    series: [
      { name: '成功', values: ok, colour: 1 },
      { name: '失败', values: service.hourly_failed_counts, colour: 'danger' },
    ],
    height: 170,
    every: 3,
    ...(hour === undefined ? {} : { selected: hours.indexOf(hour) }),
    pick: (index) => open({ service: service.service, ...(hours[index] === undefined ? {} : { hour: hours[index] }) }),
  });
}

function RequestList({ reg, view, service, open }: { reg: Reg; view: RequestsView; service: string; open: Open }) {
  const drawing = useMemo(() => {
    const all = [...view.failed.requests, ...view.slowest.requests, ...view.steps.requests];
    const own = distinct(all.filter((request) => request.service === service));
    const parts = own
      .toSorted((a, b) => Number(b.failed) - Number(a.failed) || b.duration_ms - a.duration_ms)
      .slice(0, LISTED)
      .map((request) => requestShare(reg, request, open));
    return parts.length === 0 ? null : bars({ label: '这个服务的请求', parts, columns: 2 });
  }, [reg, view, service, open]);
  if (drawing === null) return <p className="pc-detail-lead">点上面的一个小时，看那个小时里的请求。</p>;
  return <Chart drawing={drawing} />;
}

function HourList({ reg, hour, service, open }: { reg: Reg; hour: number; service: string; open: Open }) {
  const query = useRequests(hourOf(hour), false);
  if (query.data === undefined) return <Waiting error={query.error} what="正在读这个小时…" />;
  return <RequestList reg={reg} view={query.data} service={service} open={open} />;
}

function ServiceDetail({
  reg,
  view,
  service,
  hour,
  open,
}: {
  reg: Reg;
  view: RequestsView;
  service: ServiceSummary;
  hour: number | undefined;
  open: Open;
}) {
  const hours = useMemo(() => hoursOf(view.summary), [view]);
  const drawing = useMemo(() => hourColumns(service, hours, hour, open), [service, hours, hour, open]);
  return (
    <>
      <p className="pc-detail-lead">
        一共 {service.request_count} 次，其中 {service.step_count} 次是有名字的步骤，失败 {service.failed_count}{' '}
        次。点一个小时只看那一小时。
      </p>
      <Chart drawing={drawing} />
      <section>
        <h3>{hour === undefined ? '失败的和最慢的' : `${monthDay(hour)} ${clock(hour)} 起一小时，失败的和最慢的`}</h3>
        {hour === undefined ? (
          <RequestList reg={reg} view={view} service={service.service} open={open} />
        ) : (
          <HourList reg={reg} hour={hour} service={service.service} open={open} />
        )}
      </section>
      <section>
        <h3>通常多久</h3>
        <DetailRows
          items={[
            ['一半在这个时间里做完', took(service.median_ms)],
            ['100 次里第 95 次', took(service.p95_ms)],
            ['最长的一次', took(service.max_ms)],
          ]}
        />
      </section>
    </>
  );
}

/** The one window over the page: picking inside it changes its content. */
export function RequestDetail({
  reg,
  view,
  opened,
  open,
  onClose,
}: {
  reg: Reg;
  view: RequestsView;
  opened: Opened;
  open: Open;
  onClose: () => void;
}) {
  let title: string;
  let body: ReactNode;
  if ('trace' in opened) {
    title = opened.title;
    body = <TraceDetail key={opened.trace} reg={reg} trace={opened.trace} start={opened.start} />;
  } else {
    const service = view.summary.services.find((each) => each.service === opened.service);
    if (service === undefined) return null;
    title = serviceName(reg, opened.service);
    body = <ServiceDetail reg={reg} view={view} service={service} hour={opened.hour} open={open} />;
  }
  return (
    <Detail title={title} onClose={onClose}>
      {body}
    </Detail>
  );
}
