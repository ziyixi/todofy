/**
 * 用量's first screen (docs/design.md §20): how much of every allowance is used, whose requests they are, and every
 * day's requests, by the owner's groups or by app. A click opens the line, the group, the app or the day.
 */
import { bars, columns, count, ring, type Colour, type Share, type TipRow } from '@ziyixi/ui-charts';
import { Board, Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { QuotaPlan, QuotaRow, UsageAnomaly, UsageHistory, WorkerRow } from '../../../worker/src/api-types.ts';
import { formatPercent, formatQuantity, formatUsedOf, formatUtcDay } from '../lib/format';
import { QUOTA } from '../lib/labels';
import type { Reg } from '../lib/registry';
import { coloursOf, OTHERS, requestsBy, seriesByConsumer, type AppRequests, type By } from '../lib/usage';
import { NoRequests } from './NoRequests';
import { keptReading, quotaTone } from './Quotas';

/** What a click on the board opens. */
export type UsagePick =
  | { readonly kind: 'quota'; readonly id: QuotaRow['id'] }
  | { readonly kind: 'app'; readonly name: string }
  | { readonly kind: 'domain'; readonly name: string }
  | { readonly kind: 'day'; readonly day: string };

/** 12/20, from the UTC day it is counted in. */
export const shortDay = (day: string): string => `${String(Number(day.slice(5, 7)))}/${String(Number(day.slice(8)))}`;

/** The colour of a line's bar: its own trouble, or that it will not last to the period's end. */
function quotaColour(row: QuotaRow): Colour {
  const { tone } = quotaTone(row);
  if (tone === 'danger') return 'danger';
  return tone === 'warn' || (row.projected_percent ?? 0) >= 100 ? 'warn' : 1;
}

/** What stands behind a line's numbers, short enough to leave its name whole; the tip says it in full. */
function quotaNote(row: QuotaRow, anomaly: UsageAnomaly | undefined): { sub: string; tip: TipRow } | null {
  if (anomaly !== undefined) {
    const times = `${String(Math.round(anomaly.ratio))} 倍`;
    return { sub: `平时 ${times}`, tip: { name: '昨天用了', value: `平时的 ${times}` } };
  }
  const kept = keptReading(row);
  return kept === null ? null : { sub: kept.replace(' 的读数', ''), tip: { name: '用量是', value: kept } };
}

function quotaShare(row: QuotaRow, anomaly: UsageAnomaly | undefined, pick: () => void): Share {
  const note = quotaNote(row, anomaly);
  const share = {
    name: QUOTA[row.id],
    value: row.percent ?? 0,
    text: formatUsedOf(row.used, row.limit, row.unit),
    fill: (row.percent ?? 0) / 100,
    colour: quotaColour(row),
    rows: [
      {
        name: '已用',
        value:
          row.used === null ? '无数据' : `${formatQuantity(row.used, row.unit)}，${formatPercent(row.percent ?? 0)}`,
      },
      { name: '额度', value: formatQuantity(row.limit, row.unit) },
      ...(row.projected_percent === null
        ? []
        : [{ name: '照现在的速度，到期末', value: formatPercent(row.projected_percent) }]),
      ...(note === null ? [] : [note.tip]),
    ],
    pick,
  };
  return {
    ...share,
    ...(row.projected_percent === null ? {} : { forecast: row.projected_percent / 100 }),
    ...(note === null ? {} : { sub: note.sub }),
  };
}

/** Fullest first, by where each will end; the lines without data last. */
const byFullness = (a: QuotaRow, b: QuotaRow): number =>
  Math.max(b.projected_percent ?? -1, b.percent ?? -1) - Math.max(a.projected_percent ?? -1, a.percent ?? -1);

interface QuotasProps {
  rows: readonly QuotaRow[];
  plan: QuotaPlan;
  history: UsageHistory | undefined;
  onPick: (pick: UsagePick) => void;
}

function Quotas({ rows, plan, history, onPick }: QuotasProps) {
  const drawing = useMemo(
    () =>
      bars({
        label: '每项额度用了多少',
        columns: 2,
        parts: rows.toSorted(byFullness).map((row) =>
          quotaShare(
            row,
            history?.anomalies.find((anomaly) => anomaly.quota === row.id),
            () => onPick({ kind: 'quota', id: row.id }),
          ),
        ),
      }),
    [rows, history, onPick],
  );
  return (
    <Panel
      title="每项额度用了多少"
      note={`竖线是照现在的速度到${plan === 'paid' ? '账期' : '当期'}末的位置，点一项看每天`}
      span={7}
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

const BY: { value: By; label: string }[] = [
  { value: 'domain', label: '按组' },
  { value: 'app', label: '按应用' },
];

interface WhoProps {
  apps: readonly AppRequests[];
  colours: ReadonlyMap<string, Colour>;
  by: By;
  onBy: (by: By) => void;
  onPick: (pick: UsagePick) => void;
}

/** Today's requests by group or by app: the coloured ones, and the rest as one part. */
function Who({ apps, colours, by, onBy, onPick }: WhoProps) {
  const drawing = useMemo(() => {
    const total = apps.reduce((sum, app) => sum + app.requests, 0);
    const named = apps.filter((app) => colours.has(app.name));
    const others = apps.filter((app) => !colours.has(app.name));
    const share = (value: number): string => formatPercent((value / Math.max(1, total)) * 100);
    const rest = others.reduce((sum, app) => sum + app.requests, 0);
    const parts: Share[] = named.map((app) => ({
      name: app.name,
      value: app.requests,
      text: count(app.requests),
      sub: share(app.requests),
      colour: colours.get(app.name) ?? 'neutral',
      pick: () => onPick({ kind: by, name: app.name }),
    }));
    return ring({
      label: by === 'app' ? '今天的请求，按应用' : '今天的请求，按组',
      columns: 1,
      centre: { value: count(total), lines: ['次请求', '今天到现在'] },
      parts:
        rest === 0
          ? parts
          : [
              ...parts,
              {
                name: `${OTHERS} ${String(others.length)} 个`,
                value: rest,
                text: count(rest),
                sub: share(rest),
                colour: 'neutral',
                rows: others.slice(0, 8).map((app) => ({ name: app.name, value: count(app.requests) })),
                pick: () => onPick({ kind: 'app', name: OTHERS }),
              },
            ],
    });
  }, [apps, colours, by, onPick]);
  return (
    <Panel
      title="请求是谁用的"
      note={`今天（UTC）到现在，点一个看它的${by === 'app' ? ' Worker' : '应用'}`}
      span={5}
      aside={<Segmented<By> label="怎么加起来" options={BY} value={by} onChange={onBy} />}
    >
      {apps.length === 0 ? <NoRequests /> : <Chart drawing={drawing} />}
    </Panel>
  );
}

interface DaysProps {
  reg: Reg;
  history: UsageHistory;
  colours: ReadonlyMap<string, Colour>;
  by: By;
  onPick: (pick: UsagePick) => void;
}

function Days({ reg, history, colours, by, onPick }: DaysProps) {
  const { days } = history;
  const series = useMemo(() => seriesByConsumer(reg, days, colours, by), [reg, days, colours, by]);
  const drawing = useMemo(
    () =>
      columns({
        label: by === 'app' ? '每天的请求，按应用' : '每天的请求，按组',
        at: days.map((day) => shortDay(day.day)),
        series,
        height: 190,
        note: (index) => (days[index]?.partial === true ? '今天到现在' : undefined),
        pick: (index) => onPick({ kind: 'day', day: days[index]?.day ?? '' }),
      }),
    [days, series, by, onPick],
  );
  const first = days[0];
  return (
    <Panel
      title="每天的请求"
      note={first === undefined ? '还没有历史' : `${formatUtcDay(first.day)}到今天（UTC），每天只记用得最多的几个应用`}
      aside={<Legend items={series.map(({ name, colour }) => ({ name, colour: colour ?? 'neutral' }))} />}
    >
      {days.length === 0 ? (
        <p className="empty">每个 UTC 日结束后的第一次读取会记下前一天。</p>
      ) : (
        <Chart drawing={drawing} />
      )}
    </Panel>
  );
}

/** The three charts, one colour a group (or an app) in both that say who. */
export function UsageBoard({
  reg,
  rows,
  workers,
  plan,
  history,
  onPick,
}: {
  reg: Reg;
  rows: readonly QuotaRow[];
  workers: readonly WorkerRow[];
  plan: QuotaPlan;
  /** The requests' last days; undefined until read. */
  history: UsageHistory | undefined;
  onPick: (pick: UsagePick) => void;
}) {
  const [by, setBy] = useState<By>('domain');
  const apps = useMemo(() => requestsBy(reg, workers, by), [reg, workers, by]);
  const colours = useMemo(() => coloursOf(reg, history?.days ?? [], apps, by), [reg, history, apps, by]);
  return (
    <Board>
      <Quotas rows={rows} plan={plan} history={history} onPick={onPick} />
      <Who apps={apps} colours={colours} by={by} onBy={setBy} onPick={onPick} />
      {history === undefined ? (
        <div className="skeleton-block" aria-hidden="true" />
      ) : (
        <Days reg={reg} history={history} colours={colours} by={by} onPick={onPick} />
      )}
    </Board>
  );
}
