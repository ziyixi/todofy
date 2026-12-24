/**
 * A whole book from left to right. The bar is its chapters, the darker part what was read; the hills above are where the
 * marks lie thick, the ticks below where the words searched for are, the pin where the reader is.
 */
import { bin, max, range, sum } from 'd3-array';
import { scaleLinear, scaleSqrt } from 'd3-scale';
import { pointer, select } from 'd3-selection';
import { area, curveMonotoneX } from 'd3-shape';
import { chapterAt, pageAt, printed, type Chapter, type Span, type Text } from '../text.ts';

/** What the strip needs of a book: a shelf knows its length only, an open book its chapters too. */
export interface StripBook {
  readonly n: number;
  readonly chapters: readonly Pick<Chapter, 's' | 'n'>[];
}

export interface StripState {
  readonly spans?: readonly Span[];
  /** The letters where marks begin, and where the words searched for are. */
  readonly marks?: readonly number[];
  readonly hits?: readonly number[];
  /** Where the reader is. */
  readonly letter?: number;
  /** Only the bar, halfway up: a thin line at the foot of a page. */
  readonly thin?: boolean;
}

export interface Seek {
  readonly go: (letter: number) => void;
  /** The chapter and page under the pointer; null when it leaves. */
  readonly tip: (at: { readonly x: number; readonly chapter: string; readonly page: number | null } | null) => void;
  /** A drag came to nothing: the pin goes back to where the reader is. */
  readonly stay: () => void;
}

const BAR = 6;
const FOOT = 14;
const EDGE = 6;
/** Chapters narrower than this are one line: the gaps between them would be all there is to see. */
const CHAPTER_PX = 7;
/** How much a mark counts in the places beside its own. */
const NEAR = [0.3, 0.7, 1, 0.7, 0.3];

function hills(marks: readonly number[], letters: number, width: number): { at: number; high: number }[] {
  const places = Math.max(40, Math.round(width / 9));
  const bins = bin<number, number>()
    .domain([0, letters])
    .thresholds(range(0, letters, letters / places))([...marks]);
  return bins.map((each, k) => ({
    at: ((each.x0 ?? 0) + (each.x1 ?? 0)) / 2,
    high: sum(NEAR, (weight, j) => (bins[k + j - 2]?.length ?? 0) * weight),
  }));
}

export function drawStrip(svg: SVGSVGElement, book: StripBook, state: StripState): (letter: number) => number {
  const width = svg.clientWidth || 320;
  const height = svg.clientHeight || 46;
  const x = scaleLinear([0, Math.max(1, book.n)], [EDGE, width - EDGE]).clamp(true);
  const { marks = [], spans = [], hits = [], letter, thin = false } = state;
  const top = thin ? (height - BAR) / 2 : height - FOOT;
  const root = select(svg).attr('viewBox', `0 0 ${String(width)} ${String(height)}`);
  root.selectAll('*').remove();
  if (marks.length > 0) {
    const heights = hills(marks, book.n, width);
    const y = scaleSqrt([0, Math.max(2, max(heights, ({ high }) => high) ?? 2)], [top - 3, 3]);
    const shape = area<{ at: number; high: number }>()
      .curve(curveMonotoneX)
      .x(({ at }) => x(at))
      .y0(top - 3)
      .y1(({ high }) => y(high));
    root.append('path').attr('class', 'hill').attr('d', shape(heights));
  }
  const gap = book.chapters.length > 40 ? 0.6 : 1.5;
  const bar = (name: string, from: number, to: number, least: number): void => {
    root
      .append('rect')
      .attr('class', name)
      .attr('x', x(from))
      .attr('y', top)
      .attr('width', Math.max(least, x(to) - x(from) - (name === 'chapter' ? gap : 0)))
      .attr('height', BAR)
      .attr('rx', 1.5);
  };
  if (width / book.chapters.length < CHAPTER_PX) bar('chapter', 0, book.n, 1);
  else for (const { s, n } of book.chapters) bar('chapter', s, s + n, 1);
  for (const [from, to] of spans) bar('read', from, to, 1.5);
  for (const hit of hits) {
    root
      .append('line')
      .attr('class', 'hit')
      .attr('x1', x(hit))
      .attr('x2', x(hit))
      .attr('y1', top + 7)
      .attr('y2', top + 12);
  }
  if (letter !== undefined)
    root
      .append('circle')
      .attr('class', 'pin')
      .attr('cx', x(letter))
      .attr('cy', top + BAR / 2)
      .attr('r', 7);
  return (value) => x(value);
}

/** Lets a strip be pressed and dragged: it says what is under the pointer, and goes there when it is let go. */
export function seekOn(svg: SVGSVGElement, text: Text, seek: Seek, signal: AbortSignal): void {
  const scale = (): ReturnType<typeof scaleLinear<number>> =>
    scaleLinear([0, Math.max(1, text.n)], [EDGE, svg.clientWidth - EDGE]).clamp(true);
  let held = false;
  const over = (event: PointerEvent): number => {
    const x = scale();
    const letter = x.invert(pointer(event, svg)[0]);
    const chapter = text.chapters[chapterAt(text, letter)];
    if (held) select(svg).select('.pin').attr('cx', x(letter));
    if (chapter !== undefined)
      seek.tip({ x: x(letter), chapter: chapter.t, page: printed(text, pageAt(text, letter)) });
    return letter;
  };
  const leave = (): void => {
    held = false;
    seek.tip(null);
  };
  svg.addEventListener(
    'pointerdown',
    (event) => {
      held = true;
      svg.setPointerCapture(event.pointerId);
      over(event);
    },
    { signal },
  );
  svg.addEventListener(
    'pointermove',
    (event) => {
      if (held || event.pointerType === 'mouse') over(event);
    },
    { signal },
  );
  svg.addEventListener(
    'pointerup',
    (event) => {
      if (held) seek.go(Math.round(over(event)));
      leave();
    },
    { signal },
  );
  svg.addEventListener(
    'pointercancel',
    () => {
      leave();
      seek.stay();
    },
    { signal },
  );
  svg.addEventListener('pointerleave', () => held || seek.tip(null), { signal });
}
