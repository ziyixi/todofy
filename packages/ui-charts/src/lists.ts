/**
 * Many records over time, for the framework-free pages: the choice of the time that is read, and one dense line for
 * each record. `lists-react.tsx` writes the same markup in React. The chart over them is `history`.
 */
import { el, segmented, type Child } from '@ziyixi/ui-dom';
import { rangeChoices, rangeSpan, spanWords, type ReadyRange } from './range.ts';
import { stateMark } from './page.ts';
import type { State } from './words.ts';

export interface RangeBarOptions {
  /** The time that is read, as its text (range.ts). */
  readonly range: string;
  readonly onRange: (range: string) => void;
  /** When the page read its data: what 最近 7 天 is counted from. */
  readonly now: number;
  /** The stretches to press; 24 小时, 7 天, 30 天 and 全部 when left out. */
  readonly ready?: readonly ReadyRange[];
  /** What was found in it (128 封). */
  readonly note?: string;
}

/** The dates behind a ready stretch and what was found; a stretch picked by hand says its dates on its own button. */
export function rangeNote({ range, ready, note, now }: Omit<RangeBarOptions, 'onRange'>): string {
  const span = rangeChoices(range, ready).some((each) => each.value === range && each.name === '全部')
    ? null
    : rangeSpan(range, now);
  const dates = span === null || range.includes('_') ? [] : [spanWords(span)];
  return [...dates, ...(note === undefined ? [] : [note])].join('，');
}

export function rangeBar(options: RangeBarOptions): HTMLElement {
  const { range, onRange, ready } = options;
  return el(
    'div',
    { class: 'pc-range' },
    segmented(
      '时间范围',
      rangeChoices(range, ready).map(({ value, name }) => [value, name] as const),
      range,
      onRange,
    ),
    el('span', { class: 'pc-range-note' }, rangeNote(options)),
  );
}

export interface RecordRow {
  readonly id: string;
  /** When, within its group's day (14:05). */
  readonly time?: string;
  readonly state?: State;
  readonly name: string;
  /** What it was about, in the same line, cut where the line ends. */
  readonly text?: string;
  /** Its kind in a word or two (Haiku 5.5). */
  readonly kind?: string;
  /** Beside the largest one, 0 to 1: a small bar (how long it took). */
  readonly size?: number;
  /** Its numbers, right-aligned, each in its own column. On a phone only the first stays. */
  readonly figures?: readonly string[];
  readonly href?: string;
  readonly pick?: () => void;
}

export interface RecordGroup {
  /** The day, or whatever the rows are grouped by. */
  readonly title: string;
  /** What the group adds up to. */
  readonly note?: string;
  readonly rows: readonly RecordRow[];
}

export interface RecordsOptions {
  /** What the records are, for a screen reader. */
  readonly label: string;
  readonly groups: readonly RecordGroup[];
  /** The names over the figures. */
  readonly figures?: readonly string[];
}

/** Which columns the rows use: one no row fills takes no room. */
export interface RecordColumns {
  readonly time: boolean;
  readonly state: boolean;
  readonly text: boolean;
  readonly kind: boolean;
  readonly size: boolean;
  readonly figures: number;
}

export function recordColumns({ groups, figures = [] }: RecordsOptions): RecordColumns {
  const rows = groups.flatMap((group) => group.rows);
  const used = (read: (row: RecordRow) => unknown) => rows.some((row) => read(row) !== undefined);
  return {
    time: used((row) => row.time),
    state: used((row) => row.state),
    text: used((row) => row.text),
    kind: used((row) => row.kind),
    size: used((row) => row.size),
    figures: Math.max(figures.length, ...rows.map((row) => row.figures?.length ?? 0)),
  };
}

/** The grid every row lies on, so the columns stand under each other across the days. */
export function recordGrid({ time, state, text, kind, size, figures }: RecordColumns): string {
  return [
    ...(time ? ['auto'] : []),
    ...(state ? ['7px'] : []),
    text ? 'fit-content(15rem)' : 'minmax(0, 1fr)',
    ...(text ? ['minmax(0, 1fr)'] : []),
    ...(kind ? ['fit-content(11rem)'] : []),
    ...(size ? ['64px'] : []),
    ...Array.from({ length: figures }, () => 'auto'),
  ].join(' ');
}

export function recordBar(size: number | undefined): string {
  return `${Math.max(2, Math.min(1, size ?? 0) * 100)}%`;
}

function cells(row: RecordRow, columns: RecordColumns): Child[] {
  const bar = el('span', { class: 'pc-record-size' }, row.size === undefined ? null : el('i', {}));
  bar.style.setProperty('--pc-record-size', recordBar(row.size));
  return [
    columns.time && el('span', { class: 'pc-record-time' }, row.time ?? ''),
    columns.state && (row.state === undefined ? el('span', {}) : stateMark(row.state)),
    el('b', { class: 'pc-record-name' }, row.name),
    columns.text && el('span', { class: 'pc-record-text' }, row.text ?? ''),
    columns.kind && el('span', { class: 'pc-record-kind' }, row.kind ?? ''),
    columns.size && bar,
    ...Array.from({ length: columns.figures }, (_, index) =>
      el('span', { class: 'pc-record-figure' }, row.figures?.[index] ?? ''),
    ),
  ];
}

function line(row: RecordRow, columns: RecordColumns): HTMLElement {
  const attributes = { class: 'pc-record', 'data-state': row.state ?? false };
  const inside = cells(row, columns);
  if (row.href !== undefined) return el('a', { ...attributes, href: row.href }, ...inside);
  if (row.pick === undefined) return el('div', attributes, ...inside);
  const button = el('button', { ...attributes, type: 'button' }, ...inside);
  button.addEventListener('click', row.pick);
  return button;
}

/** The records, newest day first as they are given, each one line that opens its detail. */
export function records(options: RecordsOptions): HTMLElement {
  const columns = recordColumns(options);
  const names = options.figures ?? [];
  const box = el('div', { class: 'pc-records', role: 'group', 'aria-label': options.label });
  box.style.setProperty('--pc-records-grid', recordGrid(columns));
  if (names.length > 0) {
    const head = el('p', { class: 'pc-records-head', 'aria-hidden': 'true' });
    head.append(...names.map((name) => el('span', {}, name)));
    box.append(head);
  }
  for (const group of options.groups) {
    const note = group.note === undefined || group.note === '' ? null : el('small', {}, group.note);
    box.append(
      el(
        'section',
        { class: 'pc-records-group' },
        el('h3', {}, group.title, note),
        el('ul', {}, ...group.rows.map((row) => el('li', {}, line(row, columns)))),
      ),
    );
  }
  return box;
}
