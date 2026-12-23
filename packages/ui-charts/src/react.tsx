/** The charts and the overview frame for the React pages; the markup is page.ts's. */
import { Dialog, LinkButton } from '@ziyixi/ui-kit';
import { onShownAgain } from '@ziyixi/ui-dom';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { mountChart, type ChartView, type Drawing } from './chart.ts';
import { DAY_RANGES } from './days.ts';
import { history, type HistoryBins } from './history.ts';
import { RangeBar, Records } from './lists-react.tsx';
import type { RecordGroup, RecordsOptions } from './lists.ts';
import { returnFocus } from './marks.ts';
import type { Fact, FigureOptions, LegendItem, PanelOptions, Step } from './page.ts';
import { rangeOf, type Span } from './range.ts';
import { ink } from './svg.ts';
import { StateMark } from './StateMark.tsx';
import { stepNumber } from './words.ts';

export { RangeBar, Records };
export { Rail, type RailGroup, type RailItem } from './Rail.tsx';
export { StateMark };

/** For day-based ranges. Keep query keys stable during the same local day unless the owner refreshes. */
export function useDayClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const advance = () => {
      if (document.visibilityState !== 'visible') return;
      const next = Date.now();
      setNow((current) => (new Date(current).toDateString() === new Date(next).toDateString() ? current : next));
    };
    const stop = onShownAgain(advance);
    const timer = window.setInterval(advance, 15 * 60_000);
    return () => {
      stop();
      window.clearInterval(timer);
    };
  }, []);
  return [now, () => setNow(Date.now())] as const;
}

/**
 * One chart. It repaints when `drawing` is another value, so a page that renders often keeps the drawing in
 * `useMemo`; the width, the zoom and the focused mark survive a repaint.
 */
export function Chart({ drawing }: { drawing: Drawing }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<ChartView>(null);
  useLayoutEffect(() => {
    if (host.current === null) return;
    const chart = mountChart(host.current);
    view.current = chart;
    return () => {
      view.current = null;
      chart.destroy();
    };
  }, []);
  useLayoutEffect(() => {
    view.current?.update(drawing);
  }, [drawing]);
  return <div ref={host} className="pc-chart" />;
}

export function Facts({ items }: { items: readonly Fact[] }) {
  return (
    <p className="pc-facts">
      {items.map(({ name, value }) => (
        <span key={name}>
          {name} <b>{value}</b>
        </span>
      ))}
    </p>
  );
}

/** The rows under a detail window's chart: what, and how it stands. */
export function DetailRows({ items }: { items: readonly (readonly [name: string, value: string])[] }) {
  return (
    <ul className="pc-detail-rows">
      {items.map(([name, value]) => (
        <li key={name}>
          <span>{name}</span>
          <span>{value}</span>
        </li>
      ))}
    </ul>
  );
}

function StepBody({ step, index }: { step: Step; index: number }) {
  return (
    <>
      <b>
        {stepNumber(index)} {step.name}
      </b>
      <span>
        <StateMark state={step.state} />
        {step.text}
      </span>
    </>
  );
}

function StepBox({ step, index }: { step: Step; index: number }) {
  const body = <StepBody step={step} index={index} />;
  const shared = {
    className: 'pc-step',
    'data-state': step.state ?? 'ok',
    ...(step.current === true ? { 'aria-current': 'step' as const } : {}),
  };
  if (step.href !== undefined) {
    return (
      <a {...shared} href={step.href}>
        {body}
      </a>
    );
  }
  if (step.pick !== undefined) {
    return (
      <button {...shared} type="button" onClick={step.pick}>
        {body}
      </button>
    );
  }
  return <div {...shared}>{body}</div>;
}

export function Steps({ label, items }: { label: string; items: readonly Step[] }) {
  return (
    <ol className="pc-steps" aria-label={label}>
      {items.map((step, index) => (
        <li key={step.name}>
          <StepBox step={step} index={index} />
        </li>
      ))}
    </ol>
  );
}

export function Board({ children }: { children: ReactNode }) {
  return <div className="pc-board">{children}</div>;
}

type PanelProps = Omit<PanelOptions, 'aside'> & { aside?: ReactNode; children?: ReactNode };

function PanelBox({ title, note, span = 12, aside, kind, children }: PanelProps & { kind?: 'figure' }) {
  const style = { '--pc-panel-span': span } as CSSProperties;
  return (
    <section className="pc-card pc-panel" data-kind={kind} aria-label={title} style={style}>
      <header className="pc-panel-head">
        <div>
          <h2 className="pc-panel-title">{title}</h2>
          {note === undefined ? null : <p className="pc-panel-note">{note}</p>}
        </div>
        {aside}
      </header>
      {children}
    </section>
  );
}

export function Panel({ children, ...rest }: PanelProps) {
  return (
    <PanelBox {...rest}>
      <div className="pc-panel-body">{children}</div>
    </PanelBox>
  );
}

type FigureProps = Omit<FigureOptions, 'aside'> & { aside?: ReactNode; children?: ReactNode };

export function Figure({ number, unit, sub, children, ...rest }: FigureProps) {
  return (
    <PanelBox {...rest} kind="figure">
      <p className="pc-panel-number">
        {number}
        {unit === undefined ? null : <small> {unit}</small>}
      </p>
      {sub === undefined ? null : <p className="pc-panel-sub">{sub}</p>}
      <div className="pc-panel-body">{children}</div>
    </PanelBox>
  );
}

export function Legend({ items }: { items: readonly LegendItem[] }) {
  return (
    <ul className="pc-legend">
      {items.map(({ name, colour }) => (
        <li key={name}>
          <i className="pc-chart-dot" style={{ '--pc-chart-ink': ink(colour) } as CSSProperties} />
          {name}
        </li>
      ))}
    </ul>
  );
}

/**
 * The detail of what was picked in a chart, in the kit's dialog (a sheet from the bottom on a phone), its chart first.
 * Picking inside it changes its content; windows never stack.
 */
export function Detail({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  // The kit's dialog gives focus back to an HTML element only; what opens a detail is a mark in an SVG. It is known
  // before the dialog opens, and takes focus once the dialog is gone: until then the page behind takes none.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    opener.current = document.activeElement;
  }, []);
  useEffect(() => {
    const mark = opener.current;
    return () => {
      if (mark instanceof SVGElement || !mark?.isConnected) returnFocus(mark);
    };
  }, []);
  return (
    <Dialog open title={title} onClose={onClose} size="l">
      <div className="pc-detail">{children}</div>
    </Dialog>
  );
}

export interface DayHistoryProps {
  title: string;
  note?: string;
  /** The time that is read, as its text and as what it covers. */
  range: string;
  span: Span | null;
  now: number;
  /** How many the chosen time holds, in words. */
  found?: string | undefined;
  bins: HistoryBins;
  /** The hours of a short stretch, once they are counted. */
  hours?: HistoryBins | null;
  height: number;
  /** Stable, or the chart is painted again with every render. */
  onRange: (range: string) => void;
  /** In place of the chart: why the counts could not be read. */
  failed?: ReactNode;
}

/** How many there were on each day of all the time kept, and the choice of the time the page reads. */
export function DayHistory(props: DayHistoryProps) {
  const { title, note, range, span, now, found, bins, hours = null, height, onRange, failed = null } = props;
  const drawing = useMemo(
    () =>
      history({
        label: title,
        ...bins,
        height,
        cut: true,
        window: span,
        onWindow: (next) => onRange(rangeOf(next)),
        ...(hours === null ? {} : { detail: hours }),
      }),
    [title, bins, hours, height, span, onRange],
  );
  const words = found === undefined ? {} : { note: found };
  const time = <RangeBar range={range} now={now} ready={DAY_RANGES} onRange={onRange} {...words} />;
  // One series needs no legend: the time takes its place.
  const named = bins.series.map(({ name, colour = 'neutral' }) => ({ name, colour }));
  const alone = named.length === 1;
  return (
    <Panel title={title} {...(note === undefined ? {} : { note })} aside={alone ? time : <Legend items={named} />}>
      {!alone && <div className="pc-days-range">{time}</div>}
      {failed ?? <Chart drawing={drawing} />}
    </Panel>
  );
}

/** The rows that are shown at first, and more with each press. */
const [FIRST, MORE] = [14, 30];

export interface DayRecordsProps<T> extends Omit<RecordsOptions, 'groups'> {
  /** The records that are here. */
  items: readonly T[];
  groups: (items: readonly T[]) => readonly RecordGroup[];
  /** What they are counted in (次). */
  unit: string;
  /** Reads the next page; left out when these are all. */
  onMore?: (() => void) | undefined;
}

/** A list of any length: the first of it, and more when asked. It begins again under another `key`. */
export function DayRecords<T>({ items, groups, unit, onMore, ...options }: DayRecordsProps<T>) {
  const [shown, setShown] = useState(FIRST);
  function more() {
    if (shown + MORE > items.length) onMore?.();
    setShown(shown + MORE);
  }
  return (
    <>
      <Records {...options} groups={groups(items.slice(0, shown))} />
      {(shown < items.length || onMore !== undefined) && (
        <p className="pc-records-more">
          <LinkButton onClick={more}>
            再看 {MORE} {unit}
          </LinkButton>
        </p>
      )}
    </>
  );
}
