/** The large chart: where the money of the chosen months came from and went. */
import { flow, type Drawing } from '@ziyixi/ui-charts';
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Button, Segmented, Tag } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import { usd } from './format.ts';
import { inRange } from './model/book.ts';
import { flowGraph, type Graph, type Grouping } from './model/flow.ts';
import { monthOf, sameRange, within, yearOf, type MonthRange } from './model/months.ts';
import type { Open } from './model/views.ts';
import { chosenName, monthsOf, type Page } from './page.ts';

/** Narrower than this, the parts of a category are left to its window. */
const NARROW = 640;
/** With the row of small charts under it, the page fits a laptop's screen. */
const HEIGHT = 388;

function graphDrawing(graph: Graph, months: number, open: Open): Drawing {
  const into = new Map<string, number>();
  const out = new Map<string, number>();
  for (const { from, to, value } of graph.links) {
    out.set(from, (out.get(from) ?? 0) + value);
    into.set(to, (into.get(to) ?? 0) + value);
  }
  const pick = (id: string) => {
    const target = graph.targets.get(id);
    if (target !== undefined) open(target);
  };
  return flow({
    label: '收入流向各类花费和存款的图',
    stops: graph.stops.map((stop) => {
      const cents = into.get(stop.id) ?? out.get(stop.id) ?? 0;
      const rows = [
        ...(months > 1 ? [{ name: '平均每月', value: usd(cents / months) }] : []),
        ...(graph.estimatedStops.has(stop.id) ? [{ name: '口径', value: '含余额跳升估算' }] : []),
      ];
      return { ...stop, text: usd(cents), rows };
    }),
    links: graph.links.map((link) => ({ ...link, text: usd(link.value) })),
    height: HEIGHT,
    minWidth: 0,
    moving: true,
    pickStop: pick,
    pickLink: (from, to) => pick(to === 'in' ? from : to),
  });
}

/** The graph for a wide and for a narrow place; null when no money came or went. */
function useFlow(page: Page, by: Grouping, open: Open): Drawing | null {
  const { book, moves, chosen } = page;
  const months = monthsOf(page);
  return useMemo(() => {
    const graph = flowGraph(book, { range: chosen, moves, by });
    if (graph.links.length === 0) return null;
    const wide = graphDrawing(graph, months, open);
    const narrow = graphDrawing(flowGraph(book, { range: chosen, moves, by, short: true }), months, open);
    return { ...wide, paint: (frame) => (frame.width < NARROW && by === 'category' ? narrow : wide).paint(frame) };
  }, [book, moves, chosen, months, by, open]);
}

interface Preset {
  readonly name: string;
  readonly range: MonthRange;
}

/** The stretches worth one click; an earlier window has only its whole. */
function presets({ book, window }: Page): Preset[] {
  const now = monthOf(book.end);
  if (window.to !== now) return [{ name: '这 12 个月', range: window }];
  const january = yearOf(now) * 12;
  const three = now - 2;
  return [
    // In December the year is the whole strip, in January it is this month.
    ...(january === window.from ? [] : [{ name: '12 个月', range: window }]),
    ...(january === now ? [] : [{ name: '今年', range: { from: january, to: now } }]),
    // In March the year is these three.
    ...(january === three ? [] : [{ name: '近 3 个月', range: { from: three, to: now } }]),
    { name: '本月', range: { from: now, to: now } },
  ];
}

export interface FlowPanelProps {
  readonly page: Page;
  readonly choose: (range: MonthRange) => void;
  readonly playing: boolean;
  readonly play: () => void;
  readonly open: Open;
}

export function FlowPanel({ page, choose, playing, play, open }: FlowPanelProps) {
  const [by, setBy] = useState<Grouping>('category');
  const drawing = useFlow(page, by, open);
  const ranges = presets(page);
  const range = ranges.findIndex((each) => sameRange(each.range, page.chosen));
  const hasEstimated =
    inRange(page.book.rows, page.chosen).some((row) => row.estimated === true) ||
    page.moves.some((move) => within(move.row.month, page.chosen) && move.estimated === true);
  return (
    <Panel
      title={`${chosenName(page)}，钱从哪来、去了哪`}
      note={hasEstimated ? '点任何一块看明细 · 股票与退休存入按余额变化估算' : '点任何一块看明细'}
      aside={
        <div className="controls">
          {hasEstimated ? <Tag tone="info">估算</Tag> : null}
          <Segmented
            label="看法"
            value={by}
            onChange={setBy}
            options={[
              { value: 'category', label: '按类别' },
              { value: 'account', label: '按账户' },
            ]}
          />
          <Segmented
            label="时间"
            value={range}
            onChange={(index) => choose(ranges[index]?.range ?? page.window)}
            options={ranges.map((each, index) => ({ value: index, label: each.name }))}
          />
          <Button onClick={play}>{playing ? '停下' : '逐月播放'}</Button>
        </div>
      }
    >
      {drawing === null ? <p className="quiet">这段时间没有账</p> : <Chart drawing={drawing} />}
    </Panel>
  );
}
