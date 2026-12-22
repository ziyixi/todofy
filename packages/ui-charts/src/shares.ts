/**
 * Parts of a whole. `ring`: a ring with its total in the middle and the parts named beside it. `bars`: ranked rows with
 * a bar each. `split`: one thin line of parts against a limit. Rows and slices light each other up.
 */
import { max, sum } from 'd3-array';
import { arc, pie, type PieArcDatum } from 'd3-shape';
import { el } from '@ziyixi/ui-dom';
import type { Drawing, Frame } from './chart.ts';
import { draw, ink, seriesColour, type Colour } from './svg.ts';
import type { Tip, TipRow } from './tip.ts';

export interface Share {
  readonly name: string;
  readonly value: number;
  /** The amount as the page prints it ($34.1). */
  readonly text: string;
  /** A quieter second number (上限 $40). */
  readonly sub?: string;
  readonly colour?: Colour;
  /** How full the bar is, 0 to 1; the share of the largest when left out. */
  readonly fill?: number;
  /** Where it will stand at the end of the period, 0 to 1: a tick on the bar. */
  readonly forecast?: number;
  readonly rows?: readonly TipRow[];
  readonly pick?: () => void;
}

export interface BarsOptions {
  readonly label: string;
  readonly parts: readonly Share[];
  /** Columns of rows; one on a phone whatever this says. */
  readonly columns?: 1 | 2;
  /** Colour dots before the names: on in a ring's list, off for a plain ranking. */
  readonly dots?: boolean;
}

export interface RingOptions extends BarsOptions {
  /** The middle of the ring: a big number and up to two small lines. */
  readonly centre: { readonly value: string; readonly lines?: readonly string[] };
}

function shareTip(part: Share): Tip {
  const rows: TipRow[] = [{ name: '', value: part.text }];
  if (part.sub !== undefined) rows.push({ name: '', value: part.sub });
  return { title: part.name, rows: [...rows, ...(part.rows ?? [])] };
}

function colourOf(part: Share, index: number, dots: boolean): string {
  return ink(part.colour ?? (dots ? seriesColour(index) : 1));
}

type Light = (index: number | null) => void;

/** The rows; each is a button when it opens something. */
function rowList(options: BarsOptions, frame: Frame, light: Light): HTMLUListElement {
  const { parts, columns = 1, dots = false } = options;
  const most = max(parts, (part) => part.value) ?? 1;
  const list = el('ul', { class: 'pc-chart-rows', 'data-columns': String(columns) });
  parts.forEach((part, index) => {
    const bar = el('span', { class: 'pc-chart-track' }, el('i', {}));
    bar.style.setProperty('--pc-chart-ink', colourOf(part, index, dots));
    const fill = part.fill ?? part.value / (most || 1);
    bar.style.setProperty('--pc-chart-fill', `${Math.max(1.5, Math.min(1, fill) * 100)}%`);
    if (part.forecast !== undefined) {
      const tick = el('b', { 'data-over': part.forecast > 0.9 });
      tick.style.setProperty('--pc-chart-at', `${Math.min(1, part.forecast) * 100}%`);
      bar.append(tick);
    }
    const dot = dots ? el('i', { class: 'pc-chart-dot' }) : null;
    dot?.style.setProperty('--pc-chart-ink', colourOf(part, index, dots));
    const line = el(
      'span',
      { class: 'pc-chart-row-line' },
      dot,
      // The spaces keep the parts apart where the row is read as one text (its accessible name).
      el('span', { class: 'pc-chart-row-name' }, part.name),
      ' ',
      el('span', { class: 'pc-chart-row-value' }, part.text),
      ...(part.sub === undefined ? [] : [' ', el('span', { class: 'pc-chart-row-sub' }, part.sub)]),
    );
    const row =
      part.pick === undefined
        ? el('span', { class: 'pc-chart-row' }, line, bar)
        : el('button', { type: 'button', class: 'pc-chart-row' }, line, bar);
    frame.marks.add(row, {
      tip: shareTip(part),
      at: [index % columns, Math.floor(index / columns)],
      light: (on) => light(on ? index : null),
      ...(part.pick === undefined ? {} : { pick: part.pick }),
    });
    list.append(el('li', {}, row));
  });
  return list;
}

export function bars(options: BarsOptions): Drawing {
  return {
    label: options.label,
    paint: (frame) => {
      frame.root.append(rowList(options, frame, () => undefined));
    },
  };
}

const RADIUS = 100;
const HOLE = 72;

export function ring(options: RingOptions): Drawing {
  const { parts, centre, columns = 2 } = options;
  const paint = (frame: Frame) => {
    const box = el('div', { class: 'pc-chart-ring' });
    const circle = el('div', { class: 'pc-chart-circle' });
    const figure = draw(circle, 'svg', { viewBox: '-104 -104 208 208', 'aria-hidden': 'true' });
    const middle = el('p', { class: 'pc-chart-centre' }, el('b', {}, centre.value));
    for (const line of centre.lines ?? []) middle.append(el('small', {}, line));
    circle.append(middle);
    const slices = pie<Share>()
      .value((part) => part.value)
      .sort(null)
      .padAngle(0.02)(parts.filter((part) => part.value > 0));
    const shape = arc<PieArcDatum<Share>>().innerRadius(HOLE).outerRadius(RADIUS).cornerRadius(3);
    const paths = new Map<number, SVGElement>();
    const light: Light = (index) => {
      for (const [at, path] of paths) {
        if (index === null) delete path.dataset.light;
        else path.dataset.light = at === index ? 'on' : 'off';
      }
    };
    slices.forEach((slice) => {
      const index = parts.indexOf(slice.data);
      const fill = colourOf(slice.data, index, true);
      const path = draw(figure, 'path', { d: shape(slice) ?? '', fill, class: 'pc-chart-slice' });
      paths.set(index, path);
      path.addEventListener('pointerenter', () => light(index));
      path.addEventListener('pointerleave', () => light(null));
      if (slice.data.pick !== undefined) {
        path.classList.add('pc-chart-pick');
        path.addEventListener('click', slice.data.pick);
      }
    });
    box.append(circle, rowList({ ...options, columns, dots: true }, frame, light));
    frame.root.append(box);
  };
  return { label: options.label, paint };
}

export interface SplitOptions {
  readonly label: string;
  readonly parts: readonly Share[];
  /** The full line; the parts' sum when left out. */
  readonly max?: number;
}

export function split(options: SplitOptions): Drawing {
  const { parts, label } = options;
  const whole = options.max ?? sum(parts, (part) => part.value);
  const paint = (frame: Frame) => {
    const svg = frame.svg(12);
    draw(svg, 'rect', { x: 0, y: 2, width: frame.width, height: 8, rx: 4, fill: 'var(--pc-track)' });
    let at = 0;
    parts.forEach((part, index) => {
      const width = (part.value / (whole || 1)) * frame.width;
      const shape = draw(svg, 'rect', {
        x: at,
        y: 2,
        width: Math.max(2, width - 2),
        height: 8,
        rx: 2.5,
        fill: colourOf(part, index, true),
      });
      at += width;
      frame.marks.add(shape, { tip: shareTip(part), ...(part.pick === undefined ? {} : { pick: part.pick }) });
    });
  };
  return { label, paint };
}
