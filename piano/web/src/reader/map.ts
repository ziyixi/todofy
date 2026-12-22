/** The piece as a map: a block a bar, darker the longer it was practised, the passages marked, a tap to go there. */
import { button, el } from '@ziyixi/ui-dom';
import { barNear } from '../anchor.ts';
import { practiceOf, type Piece } from '../piece.ts';
import { numberOf, type Score } from '../score.ts';

export function shade(seconds: number, most: number): number {
  return most <= 0 || seconds <= 0 ? 0 : 0.18 + 0.82 * Math.sqrt(Math.min(1, seconds / most));
}

export function pieceMap(piece: Piece, score: Score, here: readonly number[], go: (bar: number) => void): HTMLElement {
  const practice = practiceOf(piece).bars;
  const most = Math.max(20, ...practice);
  const passages = piece.passages.map(({ from, to }) => [barNear(score, from), barNear(score, to)] as const);
  const passage = (bar: number): boolean => passages.some(([from, to]) => bar >= from && bar <= to);
  const rows = score.systems.map((system) =>
    el(
      'div',
      { class: 'map-row' },
      ...score.bars.slice(system.first, system.first + system.count).map((bar, k) => {
        const index = system.first + k;
        const seconds = practice[index] ?? 0;
        const block = button('', () => go(index), {
          class: 'map-bar',
          'aria-label': `第 ${String(numberOf(score, piece, index))} 小节`,
          'data-here': here.includes(index) ? 'yes' : false,
          'data-passage': passage(index) ? 'yes' : false,
        });
        block.style.flexGrow = String(bar.to - bar.from);
        block.style.setProperty('--shade', String(shade(seconds, most)));
        return block;
      }),
    ),
  );
  return el('div', { class: 'map' }, ...rows);
}
