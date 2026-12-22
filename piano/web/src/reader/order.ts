/** The bars the beat walks through, one after the other, each of them for a whole bar of beats. */
import type { Piece } from '../piece.ts';
import { numberOf, playingOrder, type Bar, type Score } from '../score.ts';

/** What the owner has set of a piece that a walk goes by. */
type Kept = Pick<Piece, 'first' | 'repeats'>;

/** Whether some of the bars are played twice. */
export const repeating = ({ bars }: Score): boolean =>
  bars.some(({ closes, ending }) => closes || ending !== undefined);

/** The print, or the owner, calls the first bar 0: the piece begins before its first whole bar. */
export const hasUpbeat = (score: Score, piece: Pick<Piece, 'first'>): boolean =>
  score.bars.length > 1 && numberOf(score, piece, 0) === 0;

/** Whether a bar stands under an ending that another one follows: played once through, only the last of them counts. */
function passedOver(bars: readonly Bar[], at: number): boolean {
  const { ending } = bars[at] ?? {};
  if (ending === undefined) return false;
  const next = bars.slice(at).find((bar) => bar.ending !== ending);
  return (next?.ending ?? 0) > ending;
}

/**
 * The order from a bar on, with the repeats or without. The upbeat is not in it: it is played into the beats counted
 * before the first bar, and after a repeat into the bar that the sign closes, which is short by as much.
 */
export function walkOrder(score: Score, piece: Kept, from: number): readonly number[] {
  const { bars } = score;
  const once = (): number[] => bars.map((_, bar) => bar).filter((bar) => bar >= from && !passedOver(bars, bar));
  const order = piece.repeats ? playingOrder(bars, from) : once();
  return hasUpbeat(score, piece) ? order.filter((bar) => bar > 0) : order;
}
