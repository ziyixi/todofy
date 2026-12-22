/** The parts of a book that were read: `[from, to)` in letters of the book, in order, none touching another. */
import { STRETCH_SLACK } from './limits.ts';

export type Span = readonly [from: number, to: number];

/** `spans` in order, those that touch (or all but touch, by `slack`) made one. */
export function merged(spans: readonly Span[], slack = STRETCH_SLACK): Span[] {
  const out: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last !== undefined && from <= last[1] + slack) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

export const lettersIn = (spans: readonly Span[]): number => spans.reduce((sum, [from, to]) => sum + to - from, 0);
