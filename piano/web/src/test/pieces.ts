/** Made-up pieces, one page of two systems with three bars each. */
import { PRINTED } from '../paper/clean.ts';
import type { SheetPage } from '../paper/read.ts';
import { blankPiece, UNIT, type Piece, type Stroke } from '../piece.ts';

const GAP = 0.008;

function systemAt(y: number): SheetPage['systems'][number] {
  return {
    left: 0.1,
    right: 0.9,
    head: 0.2,
    cuts: [0.2, 0.4, 0.6, 0.9].map((x) => ({ x, opens: false, closes: false })),
    box: { left: 0.1, right: 0.9, top: y - 0.02, bottom: y + 0.14 },
    strange: [],
    staves: [y, y + 0.08].map((top) => ({ y: top, gap: GAP })),
  };
}

export function pageOf(heights: readonly number[]): SheetPage {
  return {
    ratio: 1.4,
    slope: 0,
    systems: heights.map(systemAt),
    lean: 0,
    tone: PRINTED,
    numbers: [],
  };
}

export function pieceOf(id: string, change: Partial<Piece> = {}): Piece {
  return {
    ...blankPiece,
    id,
    title: `Piece ${id}`,
    kind: 'pdf',
    sizes: [10],
    added: 1,
    opened: 1,
    pages: [pageOf([0.2, 0.6]), pageOf([0.2])],
    reading: 1,
    ...change,
  };
}

export const fileOf = (length = 10): ArrayBuffer => Uint8Array.from({ length }, (_, k) => k + 1).buffer;

export const strokeOf = (id: string, change: Partial<Stroke> = {}): Stroke => ({
  id,
  page: 1,
  system: 0.2 * UNIT,
  colour: 'red',
  width: 24,
  points: [3000, 2100, 3100, 2200],
  ...change,
});
