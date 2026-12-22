/** The bars the beat walks through, one after the other, each of them for a whole bar of beats. */
import type { Piece } from '../piece.ts';
import { numberOf, movementOf, playingOrder, type Bar, type Score } from '../score.ts';

/** What the owner has set of a piece that a walk goes by. */
type Kept = Pick<Piece, 'first' | 'repeats'>;

/** Whether some of the bars are played twice. */
export const repeating = ({ bars }: Score): boolean =>
  bars.some(({ closes, ending }) => closes || ending !== undefined);

/** The print, or the owner, calls the first bar 0 of what a bar belongs to: it begins before its first whole bar. */
export function hasUpbeat(score: Score, piece: Pick<Piece, 'first'>, bar: number): boolean {
  const [from, to] = movementOf(score, bar);
  return to > from && numberOf(score, piece, from) === 0;
}

/** Whether a bar stands under an ending that another one follows: played once through, only the last of them counts. */
function passedOver(bars: readonly Bar[], at: number): boolean {
  const { ending } = bars[at] ?? {};
  if (ending === undefined) return false;
  const next = bars.slice(at).find((bar) => bar.ending !== ending);
  return (next?.ending ?? 0) > ending;
}

/**
 * The order from a bar on to the end of its piece or movement, with the repeats or without. The upbeat is not in it: it
 * is played into the beats counted before the first bar, and after a repeat into the bar that the sign closes, which is
 * short by as much.
 */
export function walkOrder(score: Score, piece: Kept, from: number): readonly number[] {
  const [first, last] = movementOf(score, from);
  const bars = score.bars.slice(first, last + 1);
  const start = from - first;
  const once = (): number[] => bars.map((_, bar) => bar).filter((bar) => bar >= start && !passedOver(bars, bar));
  const order = piece.repeats ? playingOrder(bars, start) : once();
  const whole = hasUpbeat(score, piece, from) ? order.filter((bar) => bar > 0) : order;
  return whole.map((bar) => first + bar);
}
