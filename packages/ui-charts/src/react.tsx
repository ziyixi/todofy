/** The charts and the overview frame for the React pages; the markup is page.ts's. */
import { Dialog } from '@ziyixi/ui-kit';
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { mountChart, type ChartView, type Drawing } from './chart.ts';
import type { Fact, FigureOptions, LegendItem, PanelOptions, Step } from './page.ts';
import { ink } from './svg.ts';
import { StateMark } from './StateMark.tsx';
import { stepNumber } from './words.ts';

export { RangeBar, Records } from './lists-react.tsx';
export { Rail, type RailGroup, type RailItem } from './Rail.tsx';
export { StateMark };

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
      if (mark instanceof SVGElement && mark.isConnected) mark.focus({ preventScroll: true });
    };
  }, []);
  return (
    <Dialog open title={title} onClose={onClose} size="l">
      <div className="pc-detail">{children}</div>
    </Dialog>
  );
}
