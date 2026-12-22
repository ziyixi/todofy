/** Takes out of a picture what is dark all over: the table a page lies on, the shadow in the fold of a book. */
import { sums, type Ink } from './ink.ts';

/** So many spaces wide and high nothing in music is dark, not even where one repeat ends and the next one begins. */
const [WIDE, HIGH] = [4, 15];

/** Whether there can be such a place, by a few points of the picture: most pages have none and are done here. */
function suspected({ on, w, h }: Ink, gap: number): boolean {
  const across = Math.round(gap * 2);
  const down = Math.round(gap * 3);
  /** Whether half of what lies around two columns, from a row up, is ink. */
  const dense = (x: number, y: number): boolean => {
    let [points, all] = [0, 0];
    for (let row = y - 3 * down; row <= y; row += 4)
      for (let at = row * w + x; at <= row * w + x + across; at += 4) {
        points += on[at] ?? 0;
        all++;
      }
    return points > all / 2;
  };
  // How many points under each other were ink, in each column that is looked at.
  const runs = new Uint8Array(Math.ceil(w / across));
  for (let y = 0; y < h; y += down)
    for (let col = 0; col < runs.length - 1; col++) {
      const at = y * w + col * across;
      const run = on[at] === 1 && on[at + across] === 1 ? (runs[col] ?? 0) + 1 : 0;
      if (run >= 4 && dense(col * across, y)) return true;
      runs[col] = run;
    }
  return false;
}

/** Staves that end at such a place would go on into it, and all systems of a page would hang together by it. */
export function litOf(ink: Ink, gap: number): Ink {
  if (!suspected(ink, gap)) return ink;
  const { on, w, h } = ink;
  const black = sums({ data: on, w, h });
  // The picture in squares a quarter of a space wide, and how much around the middle of one is ink.
  const size = Math.max(2, Math.round(gap / 4));
  const [cols, rows] = [Math.ceil(w / size), Math.ceil(h / size)];
  const share = (col: number, row: number, wide: number, high: number): number => {
    const [x, y] = [(col + 0.5) * size, (row + 0.5) * size];
    const [left, right] = [Math.max(0, Math.round(x - wide / 2)), Math.min(w, Math.round(x + wide / 2))];
    const [top, bottom] = [Math.max(0, Math.round(y - high / 2)), Math.min(h, Math.round(y + high / 2))];
    const [over, under] = [top * (w + 1), bottom * (w + 1)];
    const points =
      (black[under + right] ?? 0) - (black[over + right] ?? 0) - (black[under + left] ?? 0) + (black[over + left] ?? 0);
    return points / Math.max(1, (right - left) * (bottom - top));
  };
  const dark = new Uint8Array(cols * rows);
  const found: number[] = [];
  const take = (col: number, row: number): void => {
    dark[row * cols + col] = 1;
    found.push(row * cols + col);
  };
  for (let row = 0; row < rows; row += 4)
    for (let col = 0; col < cols; col += 4) if (share(col, row, WIDE * gap, HIGH * gap) > 0.6) take(col, row);
  if (found.length === 0) return ink;
  // From there it goes on as far as most of the ground is ink. The list grows while it is walked through.
  for (const at of found) {
    const [col, row] = [at % cols, Math.floor(at / cols)];
    for (const [x, y] of [
      [col - 1, row],
      [col + 1, row],
      [col, row - 1],
      [col, row + 1],
    ] as const)
      if (x >= 0 && x < cols && y >= 0 && y < rows && dark[y * cols + x] === 0)
        if (share(x, y, 1.5 * gap, 1.5 * gap) > 0.5) take(x, y);
  }
  const rest = on.slice();
  for (const at of found) {
    const [left, top] = [((at % cols) - 1) * size, (Math.floor(at / cols) - 1) * size];
    for (let y = Math.max(0, top); y < Math.min(h, top + 3 * size); y++)
      rest.fill(0, y * w + Math.max(0, left), y * w + Math.min(w, left + 3 * size));
  }
  return { on: rest, w, h };
}
