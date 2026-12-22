/** The pencil's lines as numbers: thinned out without a visible difference, and as a smooth path. */

/** How far a line may move by leaving points out, in ten-thousandths of the page's width: a tenth of its own width. */
const SLACK = 2.4;
/** The most points one line may have (Stroke.coordinates). */
const MOST = 2000;

/** Keeps the points a line needs (Ramer, Douglas and Peucker), in whole numbers. */
export function thinned(points: readonly number[], slack = SLACK): number[] {
  const n = points.length >> 1;
  const at = (k: number): readonly [number, number] => [points[2 * k] ?? 0, points[2 * k + 1] ?? 0];
  const keep = new Uint8Array(n);
  if (n > 0) keep[0] = keep[n - 1] = 1;
  const open: [number, number][] = [[0, n - 1]];
  for (let part = open.pop(); part !== undefined; part = open.pop()) {
    const [first, last] = part;
    const [ax, ay] = at(first);
    const [bx, by] = at(last);
    const length = Math.hypot(bx - ax, by - ay);
    let far = -1;
    let most = slack;
    for (let k = first + 1; k < last; k++) {
      const [x, y] = at(k);
      const away =
        length === 0 ? Math.hypot(x - ax, y - ay) : Math.abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / length;
      if (away <= most) continue;
      most = away;
      far = k;
    }
    if (far < 0) continue;
    keep[far] = 1;
    open.push([first, far], [far, last]);
  }
  const kept: number[] = [];
  for (let k = 0; k < n; k++) if (keep[k] === 1) kept.push(...at(k).map(Math.round));
  // Nobody writes a line like this; it is only made coarser.
  return kept.length > 2 * MOST ? thinned(points, slack * 2) : kept;
}

/** A path through the points, round where they turn. */
export function pathOf(points: readonly number[]): string {
  const n = points.length >> 1;
  const at = (k: number): readonly [number, number] => [points[2 * k] ?? 0, points[2 * k + 1] ?? 0];
  if (n === 0) return '';
  const [x0, y0] = at(0);
  let path = `M${String(x0)} ${String(y0)}`;
  if (n === 1) return `${path}l1 0`;
  for (let k = 1; k < n - 1; k++) {
    const [x, y] = at(k);
    const [nx, ny] = at(k + 1);
    path += `Q${String(x)} ${String(y)} ${String((x + nx) / 2)} ${String((y + ny) / 2)}`;
  }
  const [x, y] = at(n - 1);
  return `${path}L${String(x)} ${String(y)}`;
}

/**
 * Whether a line is to be seen in a part of its system: when a good part of it lies there. What only reaches into it
 * belongs to the bars beside it, which stand in another row.
 */
export function liesIn(points: readonly number[], from: number, to: number): boolean {
  const [low, high] = endsOf(points);
  return Math.min(high, to) - Math.max(low, from) >= (high - low) / 4;
}

/** The left and the right end of a line. */
export function endsOf(points: readonly number[]): readonly [number, number] {
  const across = points.filter((_, k) => k % 2 === 0);
  return [Math.min(...across), Math.max(...across)];
}

/** Whether a line passes a point within `reach`. */
export function passes(points: readonly number[], x: number, y: number, reach: number): boolean {
  for (let k = 0; k + 1 < points.length; k += 2) {
    const [ax, ay] = [points[k] ?? 0, points[k + 1] ?? 0];
    const [bx, by] = [points[k + 2] ?? ax, points[k + 3] ?? ay];
    const long = (bx - ax) ** 2 + (by - ay) ** 2;
    const share = long === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / long));
    if (Math.hypot(ax + share * (bx - ax) - x, ay + share * (by - ay) - y) < reach) return true;
  }
  return false;
}
