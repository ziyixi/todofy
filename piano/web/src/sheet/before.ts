/**
 * Which clefs and key stand before a row that begins inside a system: those that hold there. The page has them only at
 * the heads of systems, so for a clef that came later the head of a staff that begins with it is copied.
 */
import type { SystemPlace } from './analyse.ts';
import type { Sign } from './glyphs.ts';

/** The staff whose clef and key are drawn. Where it is not sure that they hold, they are the system's own, drawn pale. */
export interface Copied {
  readonly system: number;
  readonly staff: number;
  readonly sure: boolean;
}

const firstOf = ({ clefs = [] }: SystemPlace, staff: number): Sign | null =>
  clefs.find((clef) => clef.staff === staff)?.sign ?? null;

/** The staff nearest to a system, its own staves first, that begins with this clef and has the same key. */
function nearest(places: readonly SystemPlace[], at: number, sign: Sign): Omit<Copied, 'sure'> | undefined {
  const key = places[at]?.key;
  for (let away = 0; away < places.length; away++)
    for (const system of new Set([at - away, at + away])) {
      const place = places[system];
      if (place?.key !== key) continue;
      const staff = place?.staves.findIndex((_, index) => firstOf(place, index) === sign) ?? -1;
      if (staff >= 0) return { system, staff };
    }
  return undefined;
}

/**
 * Whether the key changes inside a system: the next one begins with another. Nobody knows where it does. Where one system
 * alone has another key, by less than three signs, some of them were not seen: that is no change for the one before it.
 */
function turns(places: readonly SystemPlace[], at: number): boolean {
  const [here, next, after] = [0, 1, 2].map((by) => places[at + by]?.key);
  if (here === undefined || next === undefined || here === next) return false;
  return after !== here || (Math.abs(next) > 2 && Math.abs(next - here) > 2);
}

/**
 * What stands before each staff of system `at` for a row that begins at `x`. The piece or movement ends before system
 * `end`: what the next one begins with says nothing about it.
 */
export function headsBefore(places: readonly SystemPlace[], at: number, x: number, end = places.length): Copied[] {
  const place = places[at];
  if (place === undefined) return [];
  const own = places.slice(0, end);
  const next = own[at + 1];
  const follows = next?.staves.length === place.staves.length ? next : undefined;
  const steady = !turns(own, at);
  return place.staves.map((_, staff): Copied => {
    const here = { system: at, staff };
    const clefs = (place.clefs ?? []).filter((clef) => clef.staff === staff);
    const held = clefs.filter((clef, index) => index === 0 || clef.x < x);
    const sign = held.at(-1)?.sign ?? null;
    if (!steady || sign === null) return { ...here, sure: false };
    // The print warns of a clef that holds from the next system on: when that begins with another one, a change was missed.
    const after = follows === undefined ? null : firstOf(follows, staff);
    if (held.length === clefs.length && after !== null && after !== sign) return { ...here, sure: false };
    if (sign === held[0]?.sign) return { ...here, sure: true };
    const other = nearest(places, at, sign);
    return other === undefined ? { ...here, sure: false } : { ...other, sure: true };
  });
}
