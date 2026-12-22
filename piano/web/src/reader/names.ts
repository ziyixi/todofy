/**
 * What bars are called: by the numbers the print gives them. Where those begin again the page says which bar is meant,
 * and where a page shows more than one piece or movement, which of those on it.
 */
import type { Piece } from '../piece.ts';
import { numberOf, type Score } from '../score.ts';

type Counted = Pick<Piece, 'first'>;

/** Whether the file holds several pieces or movements that each count from 1: then a number alone names many bars. */
const several = ({ begins }: Score): boolean => begins.length > 1;

const pageOf = ({ bars, systems }: Score, bar: number): number => (systems[bars[bar]?.system ?? 0]?.page ?? 0) + 1;

const range = (low: number, high: number): string => (low === high ? String(low) : `${String(low)}–${String(high)}`);

/** The page of a bar. */
const onPage = (score: Score, bar: number): string => `第 ${String(pageOf(score, bar))} 页`;

/** The page of a bar, and which of the pieces on it is meant where it shows more than one. */
function pieceOnPage(score: Score, bar: number): string {
  const { bars, begins } = score;
  const page = pageOf(score, bar);
  const here = begins.filter(
    (at, k) => pageOf(score, at) <= page && pageOf(score, (begins[k + 1] ?? bars.length) - 1) >= page,
  );
  const which = here.findLastIndex((at) => at <= bar) + 1;
  return onPage(score, bar) + (here.length > 1 ? `第 ${String(which)} 首` : '');
}

/** The bars from one to another. `where` says in which piece one of them is, if the file holds several. */
function said(
  score: Score,
  piece: Counted,
  [from, to]: readonly [number, number],
  where: (score: Score, bar: number) => string,
): string {
  if (!score.read) return `第 ${range(from + 1, to + 1)} 半页`;
  const [low, high] = [numberOf(score, piece, from), numberOf(score, piece, to)];
  if (!several(score)) return `第 ${range(low, high)} 小节`;
  const begun = score.begins.filter((bar) => bar > from && bar <= to).length;
  const end = begun === 1 ? '下一首' : where(score, to);
  if (begun > 0) return `${where(score, from)}第 ${String(low)} 小节到${end}第 ${String(high)} 小节`;
  const [page, last] = [pageOf(score, from), pageOf(score, to)];
  // Only one piece goes on from a page to the next.
  return `${page === last ? where(score, from) : `第 ${range(page, last)} 页`}第 ${range(low, high)} 小节`;
}

/** A bar, or all from one to another. */
export const named = (score: Score, piece: Counted, from: number, to = from): string =>
  said(score, piece, [from, to], pieceOnPage);

/** How long a score is: up to the last number, or as many bars as there are where the numbers begin again. */
export function lengthOf(score: Score, piece: Counted): string {
  const { bars, pages, read } = score;
  if (!read) return `${String(pages.length)} 页`;
  return `${String(several(score) ? bars.length : numberOf(score, piece, bars.length - 1))} 小节`;
}

/**
 * The pages on which no staff was found, in words: they are not in the score. The first and the last ones of a PDF are
 * its cover and the like, and nothing is said of them. Empty where nothing is missing.
 */
export function leftOut({ pages, systems, read }: Score, { kind }: Pick<Piece, 'kind'>): string {
  if (!read) return '';
  const [first, last] = kind === 'pdf' ? [systems[0]?.page ?? 0, systems.at(-1)?.page ?? 0] : [0, pages.length - 1];
  const out = pages.flatMap((page, k) => (page.systems.length === 0 && k >= first && k <= last ? [k + 1] : []));
  if (out.length === 0) return '';
  return `${out.length > 3 ? String(out.length) : `第 ${out.join('、')}`} 页没认出谱`;
}

/** Where in the score some bars are, which stand on the screen: there one sees which of its pieces is meant. */
export function placeOf(score: Score, piece: Counted, bars: readonly number[]): string {
  const [first, last] = [bars[0] ?? 0, bars.at(-1) ?? 0];
  if (!score.read) return `${named(score, piece, first)}，共 ${String(score.bars.length)} 半页`;
  // The bars are named with their page then: how many pages there are says more than how many bars.
  const all = several(score) ? `${String(score.pages.length)} 页` : lengthOf(score, piece);
  return `${said(score, piece, [first, last], onPage)}，共 ${all}`;
}
