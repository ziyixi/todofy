/**
 * How a piece lies on the screen. A system is never cut through the middle: it fills the width in one row, or is parted
 * at its barlines into two or three larger rows, the clefs and the key again before each. The screen is an upper and a
 * lower half; a turn changes only the half that has been played, so what comes next is always there already.
 */
import type { Score, ScoreSystem } from './score.ts';

export interface View {
  readonly width: number;
  readonly height: number;
}

/** Some bars of one system beside each other. */
export interface Row {
  readonly system: number;
  readonly first: number;
  readonly last: number;
  /** What it shows of the page, in shares of its width. */
  readonly from: number;
  readonly to: number;
  /** Whether the clefs and the key are drawn again before it. */
  readonly headed: boolean;
}

/** A row in its place: CSS pixels, `scale` for a whole page's width. */
export interface Placed extends Row {
  readonly scale: number;
  readonly top: number;
  readonly height: number;
  /** Where its bars begin: behind the clefs and the key, when they are drawn again. */
  readonly start: number;
}

export interface Layout {
  readonly panes: readonly (readonly Placed[])[];
  readonly paneHeight: number;
}

const GAP = 10;
const SHRINK = [1, 0.97, 0.94, 0.91, 0.88, 0.85, 0.82];
/** More rows a system must make the notes larger by this much, or they only give more to turn. */
const WORTH = 1.1;
/** No staff grows beyond this distance between its lines, in CSS pixels. */
const LARGEST = 21;

const gapOf = ({ place }: ScoreSystem): number => place.staves[0]?.gap ?? 0.01;
const headWidth = ({ place }: ScoreSystem): number => Math.max(0, place.head - place.box.left);
const widthOf = (row: Row, system: ScoreSystem): number => row.to - row.from + (row.headed ? headWidth(system) : 0);
const heightOf = ({ place }: ScoreSystem): number => place.box.bottom - place.box.top;

/** Parts a system's bars into at most `parts` runs of as even a width as they allow. */
function runs(widths: readonly number[], parts: number): [number, number][] {
  const total = widths.reduce((sum, width) => sum + width, 0);
  let low = Math.max(total / parts, ...widths);
  let high = total;
  const fill = (limit: number): [number, number][] => {
    const all: [number, number][] = [];
    let from = 0;
    let sum = 0;
    widths.forEach((width, index) => {
      if (index > from && sum + width > limit + 1e-9) {
        all.push([from, index - 1]);
        from = index;
        sum = 0;
      }
      sum += width;
    });
    all.push([from, widths.length - 1]);
    return all;
  };
  for (let k = 0; k < 18; k++) {
    const middle = (low + high) / 2;
    if (fill(middle).length <= parts) high = middle;
    else low = middle;
  }
  return fill(high);
}

/** The rows of one system, or of those of its bars that lie between `from` and `to`. */
function rowsOf(score: Score, index: number, parts: number, range: readonly [number, number]): Row[] {
  const system = score.systems[index];
  if (system === undefined) return [];
  const first = Math.max(system.first, range[0]);
  const last = Math.min(system.first + system.count - 1, range[1]);
  if (last < first) return [];
  const { box } = system.place;
  const gap = gapOf(system);
  const end = system.first + system.count - 1;
  const bars = score.bars.slice(first, last + 1);
  return runs(
    bars.map(({ from, to }) => to - from),
    parts,
  ).map(([a, b]) => {
    const left = first + a;
    const right = first + b;
    const start = score.bars[left];
    const headed = left > system.first;
    const from = headed ? (start?.from ?? box.left) + (start?.opens === true ? -0.6 : 0.35) * gap : box.left;
    const to = right === end ? box.right : (score.bars[right]?.to ?? box.right) + 0.3 * gap;
    return { system: index, first: left, last: right, from, to, headed };
  });
}

const systemOf = (score: Score, row: Row): ScoreSystem | undefined => score.systems[row.system];

/** How large every page is drawn so that its widest row fills the width. */
function scales(score: Score, rows: readonly Row[], width: number): Map<number, number> {
  const widest = new Map<number, number>();
  for (const row of rows) {
    const system = systemOf(score, row);
    if (system === undefined) continue;
    widest.set(system.page, Math.max(widest.get(system.page) ?? 0, widthOf(row, system)));
  }
  const scale = new Map<number, number>();
  for (const [page, share] of widest) scale.set(page, width / share);
  return scale;
}

function place(score: Score, row: Row, scale: number, limit: number): Placed {
  const system = systemOf(score, row);
  if (system === undefined) return { ...row, scale, top: 0, height: 0, start: 0 };
  const fitting = Math.min(scale, limit / heightOf(system), score.read ? LARGEST / gapOf(system) : Infinity);
  return {
    ...row,
    scale: fitting,
    top: 0,
    height: heightOf(system) * fitting,
    start: row.headed ? headWidth(system) * fitting : 0,
  };
}

/** Lays rows under each other until a half of the screen is full. */
function fill(rows: readonly Placed[], height: number): Placed[][] {
  const panes: Placed[][] = [];
  let used = Infinity;
  for (const row of rows) {
    if (used + row.height > height + 0.5) {
      panes.push([]);
      used = 0;
    }
    panes.at(-1)?.push(row);
    used += row.height + GAP;
  }
  return panes;
}

/** Spreads rows over a height, never further apart than `most`; what is left over goes above and below them. */
function spread(pane: readonly Placed[], height: number, most: number): Placed[] {
  const free = height - pane.reduce((sum, row) => sum + row.height, 0);
  const each = Math.min(free / pane.length, most);
  let top = (free - each * (pane.length - 1)) / 2;
  return pane.map((row) => {
    const placed = { ...row, top };
    top += row.height + each;
    return placed;
  });
}

/** How large the notes of all bars are together: only good to compare two layouts of one piece. */
const sizeOf = ({ panes }: Layout): number =>
  panes.flat().reduce((sum, { first, last, scale }) => sum + (last - first + 1) * scale, 0);

/**
 * The whole piece in halves of the screen, every system in `parts` rows, or in fewer when those show it as large: a half
 * may be full in height before its rows fill the width.
 */
export function arrange(score: Score, view: View, parts: number): Layout {
  const paneHeight = view.height / 2;
  const all: readonly [number, number] = [0, score.bars.length - 1];
  const rows = score.systems.flatMap((_, index) => rowsOf(score, index, parts, all));
  const scale = scales(score, rows, view.width);
  const sized = (shrink: number): Placed[] =>
    rows.map((row) => place(score, row, (scale.get(systemOf(score, row)?.page ?? 0) ?? 1) * shrink, paneHeight - 4));
  let best: Placed[][] = [];
  let least = Infinity;
  for (const shrink of SHRINK) {
    const panes = fill(sized(shrink), paneHeight - 4);
    const cost = panes.length * (1 + 1.4 * (1 - shrink));
    if (cost < least - 1e-6) {
      least = cost;
      best = panes;
    }
  }
  const layout = { panes: best.map((pane) => spread(pane, paneHeight, paneHeight * 0.4)), paneHeight };
  if (parts === 1) return layout;
  const fewer = arrange(score, view, parts - 1);
  return sizeOf(layout) < sizeOf(fewer) * WORTH ? fewer : layout;
}

/**
 * A few bars as large as the screen can show them at once, for playing them over and over. No row is wider than `most`,
 * which is tried from the widest on, and every line is parted into as few rows as that allows: two bars at the end on
 * two rows, only because the lines before them need as many, would take height from all.
 */
export function magnify(score: Score, view: View, range: readonly [number, number]): Layout {
  const wide = (rows: readonly Row[]): number =>
    rows.reduce((most, row) => {
      const system = systemOf(score, row);
      return system === undefined ? most : Math.max(most, widthOf(row, system));
    }, 0);
  const ways = score.systems.map((_, index) => [1, 2, 3, 4].map((parts) => rowsOf(score, index, parts, range)));
  let best: Placed[] = [];
  let largest = 0;
  for (const most of [...new Set(ways.flat().map(wide))].sort((a, b) => b - a)) {
    const rows = ways.flatMap((each) => each.find((some) => wide(some) <= most) ?? each.at(-1) ?? []);
    const scale = Math.min(...scales(score, rows, view.width).values());
    const placed = rows.map((row) => place(score, row, scale, view.height * 0.9));
    const height = placed.reduce((sum, row) => sum + row.height + GAP, 0);
    const shrink = Math.min(1, view.height / height);
    const size = Math.min(...placed.map((row) => row.scale)) * shrink;
    if (size > largest * 1.02) {
      largest = size;
      best = placed.map((row) => ({
        ...row,
        scale: row.scale * shrink,
        height: row.height * shrink,
        start: row.start * shrink,
      }));
    }
    // The screen is full in height: more rows only make them smaller.
    if (shrink < 1) break;
  }
  return { panes: [spread(best, view.height, view.height * 0.2)], paneHeight: view.height };
}

/** The half of the screen a bar stands on. */
export function paneOf(layout: Layout, bar: number): number {
  const at = layout.panes.findIndex((pane) => pane.some(({ first, last }) => bar >= first && bar <= last));
  return Math.max(0, at);
}

/** Where a bar lies in its row: its left end and its width, in CSS pixels. */
export function barIn(score: Score, row: Placed, bar: number): { readonly left: number; readonly width: number } {
  const { from, to } = score.bars[bar] ?? { from: 0, to: 0 };
  const left = Math.max(from, row.from);
  return { left: row.start + (left - row.from) * row.scale, width: (Math.min(to, row.to) - left) * row.scale };
}

/** The bar of a row under a point, or the nearest. */
export function barAt(score: Score, row: Placed, x: number): number {
  for (let bar = row.first; bar < row.last; bar++) {
    const { left, width } = barIn(score, row, bar);
    if (x < left + width) return bar;
  }
  return row.last;
}
