/** Tells the print under a page's last system, copyright and publisher's lines, from the music's own words and marks. */
import { between, meet, tall, wide, within, type Box, type Mark } from './marks.ts';

/** Letters in a row, a word or several. */
export interface Line {
  readonly letters: Mark[];
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** How many letters stand close behind the one before, as those of a word do and fingerings do not. */
  close: number;
}

/** Rows of at least so many letters. */
export function linesOf(marks: readonly Mark[], gap: number, least: number): Line[] {
  const letters = marks
    .filter((mark) => tall(mark) > 0.45 * gap && tall(mark) < 2.4 * gap && wide(mark) < 3 * gap)
    .sort((a, b) => a.left - b.left);
  const lines: Line[] = [];
  for (const letter of letters) {
    const { left, right, top, bottom } = letter;
    const line = lines
      .filter((each) => left - each.right < 1.3 * gap)
      .find((each) => Math.min(bottom, each.bottom) - Math.max(top, each.top) > 0.5 * (bottom - top));
    if (line === undefined) {
      lines.push({ letters: [letter], left, right, top, bottom, close: 0 });
      continue;
    }
    if (left - line.right < 0.4 * gap) line.close++;
    line.letters.push(letter);
    line.right = Math.max(line.right, right);
    line.top = Math.min(line.top, top);
    line.bottom = Math.max(line.bottom, bottom);
  }
  return lines.filter((line) => line.letters.length >= least && line.close > 0.6 * line.letters.length);
}

/** The staff a line of words stands under, and how many spaces deep. */
function under(line: Line, staves: readonly Box[], gap: number): { readonly staff: number; readonly deep: number } {
  const staff = staves.findLastIndex(
    ({ left, right, bottom }) => bottom < line.top + gap && line.left < right && line.right > left,
  );
  return { staff, deep: (line.top - (staves[staff]?.bottom ?? 0)) / gap };
}

/**
 * The rows of print under a page's last staff. A direction for the player can stand there too, so a row is print only
 * when it is far too long for one, or long and clear of the music over it, or under such a row. `free` is the ink that is
 * not known to be a system's own, as `music` is. Words as deep under another staff are lyrics, and so may be a row close
 * to a staff that is `alone` in its system.
 */
export function printOf(
  free: readonly Mark[],
  music: readonly Mark[],
  staves: readonly Box[],
  { gap, alone }: { readonly gap: number; readonly alone: boolean },
): Line[] {
  const found = linesOf(free, gap, 5).map((line) => ({
    line,
    count: line.letters.length,
    ...under(line, staves, gap),
  }));
  const sung = found.filter(({ staff, count }) => count >= 12 && staff >= 0 && staff < staves.length - 1);
  const rows = found
    .filter(({ staff, deep }) => staff === staves.length - 1 && deep > (alone ? 4 : 0))
    .filter(({ deep }) => !sung.some((other) => Math.abs(other.deep - deep) < 1))
    .sort((a, b) => a.deep - b.deep);
  const print: Line[] = [];
  for (const { line, deep } of rows) {
    const over = { ...line, top: line.top - 1.5 * gap, bottom: line.top };
    const clear = ![...free, ...music].some(
      (mark) => meet(mark, over) && !print.some((row) => within(mark, row, 0.3 * gap)),
    );
    const across = rows.filter((other) => between(other.line, line) === 0).reduce((sum, other) => sum + other.count, 0);
    const long = across >= 40 || print.some((row) => meet(row, over));
    if (across >= 60 || (long && deep > 1.5 && clear)) print.push(line);
  }
  return print;
}

/** How near a mark is to rows of print: inside of one like the dot of an i, or right beside a letter like a rule. */
export function toPrint(mark: Mark, print: readonly Line[], gap: number): number {
  if (print.some((row) => within(mark, row, 0.3 * gap))) return gap;
  const beside = (letter: Mark): boolean =>
    Math.min(mark.bottom, letter.bottom) - Math.max(mark.top, letter.top) > 0.5 * Math.min(tall(mark), tall(letter)) &&
    Math.max(letter.left - mark.right, mark.left - letter.right) < 1.6 * gap;
  return print.some(({ letters }) => letters.some(beside)) ? 2 * gap : Infinity;
}
