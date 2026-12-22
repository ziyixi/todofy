/**
 * How far two readings of one scanned page are apart (../../docs/design.md "Scanned books"). A model that cannot make
 * a page out does not say so: it writes something that sounds right, and something else when it is asked again.
 */
import type { PageReading } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { PageBlock_Kind as Kind } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';

/** The pieces that are words and nothing else; one reader's table is another's text, and a formula has many spellings. */
const WORDS: ReadonlySet<Kind> = new Set([Kind.HEADING, Kind.TEXT, Kind.ITEM, Kind.CAPTION, Kind.NOTE]);
const RUN = 3;

/** The letters and digits of a page's words, without marks, signs and spaces. */
export function lettersOf({ blocks }: Pick<PageReading, 'blocks'>): string {
  const words = blocks.filter(({ kind }) => WORDS.has(kind)).map(({ text }) => text.replaceAll(/<\/?[a-z]+>/g, ''));
  // A raised 2 and a 2 between tags are one letter.
  return words
    .join('')
    .normalize('NFKC')
    .replaceAll(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
}

/** How often each run of three letters stands in a text. */
function runsOf(letters: string): Map<string, number> {
  const runs = new Map<string, number>();
  for (let at = 0; at + RUN <= letters.length; at += 1) {
    const run = letters.slice(at, at + RUN);
    runs.set(run, (runs.get(run) ?? 0) + 1);
  }
  return runs;
}

/** The share of one text's runs of three letters the other does not have, 0 to 1; the order of the pieces is no matter. */
export function apart(one: string, other: string): number {
  const all = Math.max(one.length, other.length) - RUN + 1;
  if (all <= 0) return 0;
  const others = runsOf(other);
  let same = 0;
  for (const [run, count] of runsOf(one)) same += Math.min(count, others.get(run) ?? 0);
  return 1 - same / all;
}
