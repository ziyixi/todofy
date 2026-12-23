/**
 * A story's own chart, frozen with the issue, twice: small and still on a card, where it is a picture of the story, and
 * whole in the window and the reader, with its values. The kinds are the email's: bars, a line's columns, the parts of
 * a whole, and steps with the changed one marked.
 */
import { bars, columns, ink, type Colour, type Share } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';
import { useMemo, type CSSProperties } from 'react';
import type { EditionChart, EditionChartPoint } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';

const NEW_STEP = '新：';

export interface StepRow {
  readonly name: string;
  readonly steps: readonly { readonly text: string; readonly changed: boolean }[];
}

/** `旧方法：读入 → 新：并行写` as its parts (newsletter/src/newsletter/figures.py `step_row`). */
export function stepRow(label: string | undefined): StepRow {
  const at = (label ?? '').indexOf('：');
  const [name, rest] = at < 0 ? ['', label ?? ''] : [label!.slice(0, at), label!.slice(at + 1)];
  return {
    name,
    steps: rest.split('→').map((each) => {
      const text = each.trim();
      return { text: text.replace(NEW_STEP, '').trim(), changed: text.startsWith(NEW_STEP) };
    }),
  };
}

interface Value {
  readonly name: string;
  readonly value: number;
  readonly text: string;
}

const SYMBOLS = new Set(['%', '％', '‰', '°C']);

/** 1234.5 as 1,234.5 with a short unit beside it, as the email prints it. */
function amount(point: EditionChartPoint, unit: string): string {
  const [whole = '', part] = (point.decimal_value ?? '').split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ',') + (part === undefined ? '' : `.${part}`);
  if (SYMBOLS.has(unit)) return grouped + unit;
  return unit !== '' && unit.length <= 4 ? `${grouped} ${unit}` : grouped;
}

/** The points that have a value; one without is left out rather than drawn as zero. */
export function valuesOf(chart: EditionChart): Value[] {
  const unit = (chart.unit ?? '').trim();
  return (chart.points ?? [])
    .filter((point) => point.decimal_value)
    .map((point) => ({
      name: point.label ?? '',
      value: Number(point.decimal_value),
      text: amount(point, unit),
    }));
}

const TONES = ['tone-1', 'tone-2', 'tone-3', 'tone-4'] as const;

export function Steps({ chart, small = false }: { chart: EditionChart; small?: boolean }) {
  const rows = (chart.points ?? []).map((point) => stepRow(point.label));
  return (
    <ul className={small ? 'step-rows small' : 'step-rows'}>
      {rows.map((row, index) => (
        <li key={index}>
          {row.name ? <span className="step-name">{row.name}</span> : null}
          <ol>
            {row.steps.map((step, at) => (
              <li key={at} className={step.changed ? 'changed' : undefined}>
                {step.text}
                {step.changed ? <span className="visually-hidden">（新）</span> : null}
              </li>
            ))}
          </ol>
        </li>
      ))}
    </ul>
  );
}

function SmallBars({ values }: { values: readonly Value[] }) {
  const most = Math.max(...values.map(({ value }) => Math.abs(value)), 1e-9);
  return (
    <div className="mini-bars">
      {values.slice(0, 5).map(({ name, value, text }, index) => (
        <div key={index} className={Math.abs(value) === most ? 'most' : undefined}>
          <span>{name}</span>
          <i>
            <i style={{ width: `${(Math.abs(value) / most) * 100}%` }} />
          </i>
          <b>{text}</b>
        </div>
      ))}
    </div>
  );
}

function SmallColumns({ values }: { values: readonly Value[] }) {
  const most = Math.max(...values.map(({ value }) => value), 1e-9);
  return (
    <div className="mini-columns">
      {values.map(({ name, value, text }, index) => (
        <div key={index}>
          <b>{text}</b>
          <i>
            <i style={{ height: `${(Math.max(0, value) / most) * 100}%` }} />
          </i>
          <span>{name}</span>
        </div>
      ))}
    </div>
  );
}

function SmallShare({ values }: { values: readonly Value[] }) {
  return (
    <div className="mini-share">
      <div className="mini-share-bar">
        {values.map(({ value }, index) => (
          <i key={index} className={TONES[index]} style={{ flexGrow: Math.max(0, value) }} />
        ))}
      </div>
      {values.map(({ name, text }, index) => (
        <div key={index}>
          <i className={TONES[index]} />
          <span>{name}</span>
          <b>{text}</b>
        </div>
      ))}
    </div>
  );
}

/** Whether a chart has enough to draw. */
export const drawable = (chart: EditionChart | undefined): chart is EditionChart =>
  chart !== undefined && (chart.kind === 'steps' ? (chart.points ?? []).length > 0 : valuesOf(chart).length > 1);

/** The chart as a card's picture. */
export function SmallChart({ chart }: { chart: EditionChart }) {
  const values = valuesOf(chart);
  return (
    <div className="mini-chart" aria-hidden="true">
      <p>{chart.question}</p>
      {chart.kind === 'steps' ? <Steps chart={chart} small /> : null}
      {chart.kind === 'line' ? <SmallColumns values={values} /> : null}
      {chart.kind === 'share' ? <SmallShare values={values} /> : null}
      {chart.kind === 'bar' ? <SmallBars values={values} /> : null}
    </div>
  );
}

function drawingOf(chart: EditionChart, colour: Colour) {
  const label = chart.alt_text || chart.question || '';
  const values = valuesOf(chart);
  if (chart.kind === 'line') {
    // An axis step between the readings can need one more decimal place.
    const digits = Math.max(0, ...(chart.points ?? []).map((point) => point.decimal_value?.split('.')[1]?.length ?? 0));
    return columns({
      label,
      at: values.map(({ name }) => name),
      series: [{ name: chart.metric || '数值', values: values.map(({ value }) => value), colour }],
      height: 190,
      format: (value) => value.toLocaleString('en-US', { maximumFractionDigits: Math.min(20, digits + 1) }),
      every: 1,
    });
  }
  const whole = values.reduce((sum, { value }) => sum + Math.max(0, value), 0);
  const most = Math.max(...values.map(({ value }) => Math.abs(value)), 1e-9);
  const share = chart.kind === 'share';
  const parts = values.map(({ name, value, text }): Share => ({
    name,
    value: Math.abs(value),
    text,
    fill: Math.abs(value) / (share ? whole || 1 : most),
    ...(share ? {} : { colour: value < 0 ? ('danger' as const) : colour }),
  }));
  return bars({ label, parts, dots: share });
}

/** The chart whole: its question, the drawing, and what it measures. */
export function StoryChart({ chart, colour }: { chart: EditionChart; colour: Colour }) {
  const drawing = useMemo(() => (chart.kind === 'steps' ? null : drawingOf(chart, colour)), [chart, colour]);
  const unit = (chart.unit ?? '').trim();
  // A short unit stands beside every value already; a line's values are bare numbers.
  const told = chart.kind !== 'line' && (SYMBOLS.has(unit) || unit.length <= 4);
  const notes = [chart.caption, chart.limitations, !told && unit && `单位：${unit}。`].filter(Boolean).join(' ');
  return (
    <figure className="story-chart" style={{ '--art': ink(colour) } as CSSProperties}>
      <figcaption>{chart.question}</figcaption>
      {drawing === null ? <Steps chart={chart} /> : <Chart drawing={drawing} />}
      {notes ? <p className="muted small">{notes}</p> : null}
    </figure>
  );
}
