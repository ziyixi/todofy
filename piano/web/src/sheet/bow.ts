/** How a page bends: fitted to its staves, which were found bit by bit from the left to the right. */

/** Points of the first line of what may be a staff. */
export type Points = readonly { readonly x: number; readonly y: number }[];

/** For the middle of each strip of a page, how many points lower the paper lies there than halfway across. */
export interface Bow {
  /** At half the height of the page. */
  readonly middle: readonly number[];
  /** How much more at its foot, and how much less at its top. */
  readonly more: readonly number[];
}

/** Solves equations whose matrix is symmetric and positive. The last column is what each of them must make. */
function solve(rows: readonly Float64Array[]): number[] {
  const n = rows.length;
  rows.forEach((row, at) => {
    for (const other of rows.slice(at + 1)) {
      const times = (other[at] ?? 0) / (row[at] ?? 1);
      if (times !== 0) for (let col = at; col <= n; col++) other[col] = (other[col] ?? 0) - times * (row[col] ?? 0);
    }
  });
  const found = new Array<number>(n).fill(0);
  for (let at = n - 1; at >= 0; at--) {
    const row = rows[at] ?? new Float64Array(n + 1);
    let rest = row[n] ?? 0;
    for (let col = at + 1; col < n; col++) rest -= (row[col] ?? 0) * (found[col] ?? 0);
    found[at] = rest / (row[at] ?? 1);
  }
  return found;
}

/** How stiff paper is: a kink of a point from strip to strip weighs as much as so many spots a point away. */
const STIFF = 12;
/** What lies farther than this from where the others put it, in points, counts little: it is no staff. */
const NEAR = 1.5;

/**
 * Every spot is the height of its trail, and the bow of its strip there. All heights and the whole bow are found
 * together, so a staff that goes only half across the page helps as well; `h` is the height of the page.
 */
export function bowOf(
  trails: readonly Points[],
  strips: number,
  { w, h }: { readonly w: number; readonly h: number },
): Bow {
  const n = 2 * strips + trails.length;
  const usual = (spots: Points): number => spots.map(({ y }) => y).sort((a, b) => a - b)[spots.length >> 1] ?? 0;
  let found = [...new Array<number>(2 * strips).fill(0), ...trails.map(usual)];
  for (let round = 0; round < 5; round++) {
    const rows = Array.from({ length: n }, () => new Float64Array(n + 1));
    /** One more equation: these unknowns, each so many times, make `sum`. */
    const add = (terms: readonly (readonly [number, number])[], sum: number, weight: number): void => {
      for (const [at, times] of terms) {
        const row = rows[at] ?? new Float64Array(n + 1);
        for (const [other, more] of terms) row[other] = (row[other] ?? 0) + weight * times * more;
        row[n] = (row[n] ?? 0) + weight * times * sum;
      }
    };
    const at = (index: number): number => found[index] ?? 0;
    trails.forEach((spots, index) => {
      const own = 2 * strips + index;
      const deep = (2 * at(own)) / h - 1;
      for (const { x, y } of spots) {
        const place = (x * strips) / w - 0.5;
        const strip = Math.min(Math.max(0, Math.floor(place)), strips - 2);
        const next = place - strip;
        const below = strips + strip;
        const terms = [
          [own, 1],
          [strip, 1 - next],
          [strip + 1, next],
          [below, deep * (1 - next)],
          [below + 1, deep * next],
        ] as const;
        const off = round === 0 ? 0 : (y - terms.reduce((sum, [index, times]) => sum + times * at(index), 0)) / NEAR;
        add(terms, y, 1 / (1 + off * off) ** 2);
      }
      add([[own, 1]], at(own), 1e-6);
    });
    for (const from of [0, strips]) {
      for (let k = from + 2; k < from + strips; k++) {
        const kink = [
          [k - 2, 1],
          [k - 1, -2],
          [k, 1],
        ] as const;
        add(kink, 0, STIFF);
      }
      add([[from + (strips >> 1), 1]], 0, 1e4);
      add([[from, 1]], 0, 1e-6);
    }
    found = solve(rows);
  }
  return { middle: found.slice(0, strips), more: found.slice(strips, 2 * strips) };
}
