/**
 * Two grids. `matrix`: one row per thing, one cell per day, coloured by how that day went. `heat`: a weekday by hour
 * field, darker where there was more.
 */
import { max } from 'd3-array';
import { count, footLabel, LABEL_ROW } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { draw, ink, rowName, textWidth, type Colour } from './svg.ts';
import type { Tip } from './tip.ts';

export type CellState = 'ok' | 'warn' | 'danger' | 'idle' | 'unknown';

export interface MatrixCell {
  readonly state: CellState;
  /** What the day was like, in words; the state's own word when left out. */
  readonly text?: string;
}

export interface MatrixRow {
  readonly name: string;
  /** What it belongs to; rows of one group stand together, its name once beside the first and a gap after the last. */
  readonly group?: string;
  /** The whole name, for the tip and a screen reader, of a row whose own is short beside its group's (备份). */
  readonly title?: string;
  readonly cells: readonly MatrixCell[];
  readonly pickName?: () => void;
}

export interface MatrixOptions {
  readonly label: string;
  readonly at: readonly string[];
  readonly rows: readonly MatrixRow[];
  readonly rowHeight?: number;
  /** Label every n-th day, counted from the last. */
  readonly every?: number;
  readonly pick?: (row: number, column: number) => void;
}

const CELL: Readonly<Record<CellState, { readonly colour: Colour; readonly word: string; readonly tall: number }>> = {
  ok: { colour: 'ok-soft', word: '正常', tall: 1 },
  warn: { colour: 'warn', word: '有小问题', tall: 1 },
  danger: { colour: 'danger', word: '中断过', tall: 1 },
  idle: { colour: 'quiet', word: '没有活动', tall: 1 },
  unknown: { colour: 'quiet', word: '没有记录', tall: 0.28 },
};
const SEAM = 3;
/** Between two groups of rows. */
export const GROUP_GAP = 7;

type Grouped = Pick<MatrixRow, 'group'>;

const opensGroup = (rows: readonly Grouped[], line: number): boolean =>
  rows[line]?.group !== undefined && rows[line].group !== rows[line - 1]?.group;

/** Where each row starts, with a gap before every group but the first and `head` above each; and where the last one ends. */
export function rowTops(
  rows: readonly Grouped[],
  rowHeight: number,
  head = 0,
): { readonly tops: readonly number[]; bottom: number } {
  let above = 0;
  const tops = rows.map((row, line) => {
    if (line > 0 && row.group !== rows[line - 1]?.group) above += GROUP_GAP;
    if (opensGroup(rows, line)) above += head;
    return line * rowHeight + above;
  });
  return { tops, bottom: rows.length * rowHeight + above };
}

/** The line a group's name has for itself above its rows, where the grid is too narrow for a column of such names. */
const HEAD_ROW = 17;
const WIDEST_GROUPS = 0.2;

function paintMatrix(options: MatrixOptions, frame: Frame): void {
  const { at, rows, rowHeight = 21, every = 1, pick } = options;
  const groups = max(rows, (row) => (row.group === undefined ? 0 : textWidth(row.group, 11) + 10)) ?? 0;
  const head = groups > frame.width * WIDEST_GROUPS ? HEAD_ROW : 0;
  const grouped = head > 0 ? 0 : groups;
  const left = grouped + Math.min(frame.width * 0.36, (max(rows, (row) => textWidth(row.name)) ?? 0) + 12);
  const step = (frame.width - left) / Math.max(1, at.length);
  const { tops, bottom } = rowTops(rows, rowHeight, head);
  const svg = frame.svg(bottom + LABEL_ROW);
  rows.forEach((row, line) => {
    const top = tops[line] ?? 0;
    const middle = top + rowHeight / 2 + 4;
    if (opensGroup(rows, line))
      draw(svg, 'text', { x: 0, y: head > 0 ? top - 5 : middle, class: 'pc-chart-group' }, row.group);
    const { title = row.name } = row;
    const name = rowName(svg, row.name, middle, left - grouped - 8, grouped);
    if (row.pickName !== undefined) {
      frame.marks.add(name, { tip: { title }, at: [-1, line], pick: row.pickName });
    }
    row.cells.forEach((cell, column) => {
      const { colour, word, tall } = CELL[cell.state];
      const height = (rowHeight - SEAM) * tall;
      const shape = draw(svg, 'g', { class: 'pc-chart-cell' });
      draw(shape, 'rect', { class: 'pc-chart-hit', x: left + column * step, y: top, width: step, height: rowHeight });
      draw(shape, 'rect', {
        x: left + column * step + SEAM / 2,
        y: top + (rowHeight - height) / 2,
        width: Math.max(2, step - SEAM),
        height,
        rx: 3,
        fill: ink(colour),
      });
      frame.marks.add(shape, {
        tip: { title: `${title} ${at[column] ?? ''}`, rows: [{ name: '', value: cell.text ?? word }] },
        at: [column, line],
        ...(pick === undefined ? {} : { pick: () => pick(line, column) }),
      });
    });
  });
  const apart = Math.max(every, Math.ceil(((max(at, (text) => textWidth(text, 11)) ?? 0) + 8) / step));
  at.forEach((text, column) => {
    if ((at.length - 1 - column) % apart !== 0) return;
    footLabel(svg, text, left + (column + 0.5) * step, frame.width, bottom + LABEL_ROW - 5);
  });
}

export function matrix(options: MatrixOptions): Drawing {
  return { label: options.label, paint: (frame) => paintMatrix(options, frame) };
}

export interface HeatOptions {
  readonly label: string;
  readonly rows: readonly string[];
  readonly columns: readonly string[];
  /** values[row][column]; null where the hour has not come yet or nothing was recorded. */
  readonly values: readonly (readonly (number | null)[])[];
  readonly height?: number;
  readonly unit?: string;
  readonly format?: (value: number) => string;
  readonly every?: number;
  readonly pick?: (row: number, column: number) => void;
}

/** One hue, light to dark, in steps the eye can rank; nothing at all is the quiet ground. */
function shade(value: number, top: number): string {
  if (value <= 0) return ink('quiet');
  const share = 14 + Math.round((value / top) * 86);
  return `color-mix(in srgb, var(--pc-series-1) ${share}%, var(--pc-surface))`;
}

function heatTip(options: HeatOptions, row: number, column: number, value: number | null): Tip {
  const { format = count, unit = '' } = options;
  const text = value === null ? '没有记录' : `${format(value)}${unit}`;
  return { title: `${options.rows[row] ?? ''} ${options.columns[column] ?? ''}`, rows: [{ name: '', value: text }] };
}

function paintHeat(options: HeatOptions, frame: Frame): void {
  const { rows, columns, values, height = 240, every = 6, pick } = options;
  const left = (max(rows, (row) => textWidth(row)) ?? 0) + 10;
  const bottom = height - LABEL_ROW;
  const [wide, tall] = [(frame.width - left) / Math.max(1, columns.length), bottom / Math.max(1, rows.length)];
  const top = max(values, (row) => max(row, (value) => value ?? 0)) ?? 1;
  const svg = frame.svg(height);
  rows.forEach((name, row) => {
    draw(svg, 'text', { x: 0, y: (row + 0.5) * tall + 4, class: 'pc-chart-name' }, name);
    columns.forEach((_, column) => {
      const value = values[row]?.[column] ?? null;
      const cell = draw(svg, 'rect', {
        class: 'pc-chart-cell',
        x: left + column * wide + 1,
        y: row * tall + 1,
        width: Math.max(1, wide - 2),
        height: Math.max(1, tall - 2),
        rx: 3,
        fill: value === null ? 'transparent' : shade(value, top || 1),
      });
      frame.marks.add(cell, {
        tip: heatTip(options, row, column, value),
        at: [column, row],
        ...(pick === undefined || value === null ? {} : { pick: () => pick(row, column) }),
      });
    });
  });
  columns.forEach((text, column) => {
    if (column % every !== 0) return;
    draw(svg, 'text', { x: left + (column + 0.5) * wide, y: height - 5, 'text-anchor': 'middle' }, text);
  });
}

export function heat(options: HeatOptions): Drawing {
  return { label: options.label, paint: (frame) => paintHeat(options, frame) };
}
