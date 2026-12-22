/** Where a bar stands on its page, and which bar stands at a place: what is kept is always the place. */
import { UNIT, type Spot } from './piece.ts';
import type { Score, ScoreSystem } from './score.ts';

/** Where a system's first staff begins, or its box when nobody found a staff in it. */
export function heightOf({ place }: ScoreSystem): number {
  return Math.round((place.staves[0]?.y ?? place.box.top) * UNIT);
}

/** The middle of a bar, on the first staff of its system. */
export function spotOf(score: Score, bar: number): Spot {
  const { system: index, from, to } = score.bars[bar] ?? { system: 0, from: 0, to: 0 };
  const system = score.systems[index];
  if (system === undefined) return { page: 1, x: 0, y: 0 };
  return { page: system.page + 1, x: Math.round(((from + to) / 2) * UNIT), y: heightOf(system) };
}

/** The system that begins at a height of a page, or the nearest one: of that page when it has any. */
export function systemNear(score: Score, page: number, y: number): number {
  let best = 0;
  let least = Infinity;
  score.systems.forEach((system, index) => {
    const away = Math.abs(system.page + 1 - page) * 100 * UNIT + Math.abs(heightOf(system) - y);
    if (away >= least) return;
    least = away;
    best = index;
  });
  return best;
}

/** The bar at a place, or the nearest one of its system. */
export function barNear(score: Score, { page, x, y }: Spot): number {
  const system = score.systems[systemNear(score, page, y)];
  if (system === undefined) return 0;
  for (let bar = system.first; bar < system.first + system.count - 1; bar++)
    if (x < (score.bars[bar]?.to ?? 0) * UNIT) return bar;
  return system.first + Math.max(0, system.count - 1);
}
