/** The first chart: where the money of the chosen months came from and went, with the months under it. */
import { flow, type Drawing } from '@ziyixi/ui-charts';
import { Chart, Panel } from '@ziyixi/ui-charts/react';
import { Button, Segmented } from '@ziyixi/ui-kit';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { usd } from './format.ts';
import { inRange } from './model/book.ts';
import { flowGraph, type Graph, type Grouping } from './model/flow.ts';
import { monthOf, sameRange, yearOf, type MonthRange } from './model/months.ts';
import type { Open } from './model/views.ts';
import { chosenName, type Page } from './page.ts';
import { Strip } from './Strip.tsx';

/** Narrower than this, the parts of a category are left to its window. */
const NARROW = 640;
const STOP_ROOM = 25;
const PLAY_MS = 1500;

/** How many stops the fullest column has. */
function crowdOf({ stops }: Graph): number {
  const columns = new Map<number, number>();
  for (const { column } of stops) columns.set(column, (columns.get(column) ?? 0) + 1);
  return Math.max(0, ...columns.values());
}

interface GraphStyle {
  readonly months: number;
  readonly height: number;
  readonly open: Open;
}

function graphDrawing(graph: Graph, { months, height, open }: GraphStyle): Drawing {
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
    height,
    minWidth: 0,
    moving: true,
    pickStop: pick,
    pickLink: (from, to) => pick(to === 'in' ? from : to),
  });
}

/** The graph for a wide and for a narrow place. As high as the whole strip's needs: the strip under it stays put. */
function useFlow(page: Page, by: Grouping, open: Open): Drawing {
  const { book, moves, window, chosen } = page;
  const crowd = useMemo(() => crowdOf(flowGraph(book, { range: window, moves, by })), [book, moves, window, by]);
  return useMemo(() => {
    const months = chosen.to - chosen.from + 1;
    const wide = graphDrawing(flowGraph(book, { range: chosen, moves, by }), {
      months,
      height: Math.max(340, crowd * STOP_ROOM),
      open,
    });
    const short = flowGraph(book, { range: chosen, moves, by, short: true });
    const narrow = graphDrawing(short, { months, height: 420, open });
    return { ...wide, paint: (frame) => (frame.width < NARROW && by === 'category' ? narrow : wide).paint(frame) };
  }, [book, moves, chosen, by, open, crowd]);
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
  /** Moves the strip a year back or on; null where there is nothing more. */
  readonly earlier: (() => void) | null;
  readonly later: (() => void) | null;
}

export function FlowPanel({ page, choose, open, earlier, later }: FlowPanelProps) {
  const [by, setBy] = useState<Grouping>('category');
  const drawing = useFlow(page, by, open);
  const [playing, toggle] = usePlay(page, choose);
  const ranges = presets(page);
  const range = ranges.findIndex((each) => sameRange(each.range, page.chosen));
  return (
    <Panel
      title={`${chosenName(page)}，钱从哪来、去了哪`}
      note="下面每个月左边是收入，右边是花掉的；拖一段月份就换时间，点任何一块看明细"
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
      <Strip page={page} choose={choose} />
      {earlier === null && later === null ? null : (
        <div className="years">
          <Button size="s" kind="quiet" disabled={earlier === null} onClick={() => earlier?.()}>
            ‹ 再早一年
          </Button>
          <Button size="s" kind="quiet" disabled={later === null} onClick={() => later?.()}>
            晚一年 ›
          </Button>
        </div>
      )}
    </Panel>
  );
}
