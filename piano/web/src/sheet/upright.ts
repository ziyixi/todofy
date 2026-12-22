/** How the upright strokes of a page lean, its stems and barlines: that is what perspective shows in. */
import type { Ink } from './ink.ts';

/**
 * How far right a line that is upright on the paper goes with every row down: halfway across the page, and how much more
 * with every point to the right. The second is 0 unless the page was seen aslant from above or below.
 */
export interface Tilt {
  readonly middle: number;
  readonly more: number;
}

interface Stroke {
  /** Where it crosses half the height of the page, or would if it were long enough. */
  readonly x: number;
  readonly tilt: number;
  readonly long: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Follows a thin stroke by `step` rows at a time, over the lines and notes that cross it, and answers where it ends. */
function endOf({ on, w, h }: Ink, start: Point, step: number, thin: number): Point {
  let end = start;
  let away = 0;
  for (let y = start.y + step; y > 0 && y < h; y += step) {
    const row = y * w;
    const guess = Math.round(end.x + away * (y - end.y));
    const near = [guess, guess - 1, guess + 1].find((x) => on[row + x] === 1);
    if (near === undefined) break;
    let left = near;
    let right = near + 1;
    while (right - left <= thin && on[row + left - 1] === 1) left--;
    while (right - left <= thin && on[row + right] === 1) right++;
    if (right - left > thin) continue;
    end = { x: (left + right - 1) / 2, y };
    away = (end.x - start.x) / (y - start.y);
  }
  return end;
}

function strokesOf(ink: Ink, gap: number): Stroke[] {
  const { on, w, h } = ink;
  const thin = Math.max(3, Math.round(gap * 0.35));
  const step = Math.max(2, Math.round(gap * 0.3));
  const strokes: Stroke[] = [];
  for (let y = Math.round(2 * gap); y < h - 2 * gap; y += Math.round(2 * gap))
    for (let x = 1; x < w; x++) {
      if (on[y * w + x] === 0) continue;
      const left = x;
      while (x < w && on[y * w + x] === 1) x++;
      if (x - left > thin) continue;
      const start = { x: (left + x - 1) / 2, y };
      const [top, foot] = [endOf(ink, start, -step, thin), endOf(ink, start, step, thin)];
      const long = foot.y - top.y;
      const tilt = (foot.x - top.x) / long;
      if (long > 3 * gap) strokes.push({ x: top.x + tilt * (h / 2 - top.y), tilt, long: Math.min(long / gap, 16) });
    }
  return strokes;
}

/** How far a stroke may lean from the others and still count, closer from round to round: clefs and letters slant. */
const LIKE = [0.04, 0.025, 0.015, 0.01, 0.006, 0.006];
const ENOUGH = 40;

export function tiltOf(ink: Ink, gap: number): Tilt {
  const strokes = strokesOf(ink, gap);
  if (strokes.length < ENOUGH) return { middle: 0, more: 0 };
  let middle = strokes.map(({ tilt }) => tilt).sort((a, b) => a - b)[strokes.length >> 1] ?? 0;
  let more = 0;
  for (const like of LIKE) {
    let [all, sx, sy, sxx, sxy] = [0, 0, 0, 0, 0];
    for (const { x, tilt, long } of strokes) {
      const across = x - ink.w / 2;
      const off = (tilt - middle - more * across) / like;
      const weight = (long / (1 + off * off)) ** 2;
      all += weight;
      sx += weight * across;
      sy += weight * tilt;
      sxx += weight * across * across;
      sxy += weight * across * tilt;
    }
    // Strokes that nearly all stand at one place, as the left ends of systems without barlines, tell nothing of it.
    const spread = all * sxx - sx * sx;
    more = spread > (all * ink.w * 0.1) ** 2 ? (all * sxy - sx * sy) / spread : 0;
    middle = (sy - more * sx) / all;
  }
  return { middle, more };
}
