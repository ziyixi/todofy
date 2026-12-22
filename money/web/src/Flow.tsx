/** The large chart: where the money of the chosen months came from and went. */
import { flow, type Drawing } from '@ziyixi/ui-charts';
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Button, Segmented } from '@ziyixi/ui-kit';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { usd } from './format.ts';
import { inRange } from './model/book.ts';
import { flowGraph, type Graph, type Grouping } from './model/flow.ts';
import { monthOf, sameRange, yearOf, type MonthRange } from './model/months.ts';
import type { Open } from './model/views.ts';
import { chosenName, monthsOf, type Page } from './page.ts';

/** Narrower than this, the parts of a category are left to its window. */
const NARROW = 640;
/** With the row of small charts under it, the page fits a laptop's screen. */
const HEIGHT = 388;
const PLAY_MS = 1500;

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
      const rows = months > 1 ? [{ name: '平均每月', value: usd(cents / months) }] : [];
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

/** The graph for a wide and for a narrow place. */
function useFlow(page: Page, by: Grouping, open: Open): Drawing {
  const { book, moves, chosen } = page;
  const months = monthsOf(page);
  return useMemo(() => {
    const wide = graphDrawing(flowGraph(book, { range: chosen, moves, by }), months, open);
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
  return [
    // In December the year is the whole strip, in January it is this month.
    ...(january === window.from ? [] : [{ name: '12 个月', range: window }]),
    ...(january === now ? [] : [{ name: '今年', range: { from: january, to: now } }]),
    { name: '近 3 个月', range: { from: now - 2, to: now } },
    { name: '本月', range: { from: now, to: now } },
  ];
}

/** Steps through the months of the window, then shows all of it again. */
function usePlay(page: Page, choose: (range: MonthRange) => void): [playing: boolean, toggle: () => void] {
  const [playing, setPlaying] = useState(false);
  const { window, chosen } = page;
  const step = useEffectEvent(() => {
    if (chosen.to < window.to) choose({ from: chosen.to + 1, to: chosen.to + 1 });
    else {
      setPlaying(false);
      choose(window);
    }
  });
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(step, PLAY_MS);
    return () => clearInterval(timer);
  }, [playing]);
  const toggle = () => {
    if (!playing) choose({ from: window.from, to: window.from });
    setPlaying(!playing);
  };
  return [playing, toggle];
}

export interface FlowPanelProps {
  readonly page: Page;
  readonly choose: (range: MonthRange) => void;
  readonly open: Open;
}

export function FlowPanel({ page, choose, open }: FlowPanelProps) {
  const [by, setBy] = useState<Grouping>('category');
  const drawing = useFlow(page, by, open);
  const [playing, toggle] = usePlay(page, choose);
  const ranges = presets(page);
  const range = ranges.findIndex((each) => sameRange(each.range, page.chosen));
  return (
    <Panel
      title={`${chosenName(page)}，钱从哪来、去了哪`}
      note="点任何一块看明细"
      aside={
        <div className="controls">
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
          <Button onClick={toggle}>{playing ? '停下' : '逐月播放'}</Button>
        </div>
      }
    >
      {inRange(page.book.rows, page.chosen).length === 0 ? <p className="quiet">这段时间没有账</p> : null}
      <Chart drawing={drawing} />
    </Panel>
  );
}
