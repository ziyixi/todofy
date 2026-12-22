/** What a line of 请求追踪 opens: one piece of work on a time axis, from its first step to its last. */
import { split, timeline, type Drawing, type TimelineRun } from '@ziyixi/ui-charts';
import { Chart, Detail, Legend } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { Span, Step } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { toApiError } from '../api/client';
import { useRequestWork } from '../api/queries';
import type { Reg } from '../lib/registry';
import {
  countSteps,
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
import type { Opened } from './RequestList';

const LINES = 40;
const LISTED = 10;
const KIND_COLOURS = { own: 1, outside: 3, wait: 'neutral' } as const;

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

function Waiting({ error }: { error: unknown }) {
  if (error !== null) return <p className="pc-detail-lead">读不到：{toApiError(error).message}</p>;
  return (
    <p className="pc-detail-lead" role="status">
      正在把每一步拼起来…
    </p>
  );
}

/** The window over the page. */
export function RequestDetail({ reg, opened, onClose }: { reg: Reg; opened: Opened; onClose: () => void }) {
  const query = useRequestWork(opened.trace, opened.start);
  return (
    <Detail title={opened.title} onClose={onClose}>
      {query.data === undefined ? (
        <Waiting error={query.error} />
      ) : (
        <TraceBody reg={reg} steps={query.data.work.steps} cut={query.data.work.cut} />
      )}
    </Detail>
  );
}
