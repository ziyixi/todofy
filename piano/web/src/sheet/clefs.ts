/** The clefs of a page: the one each staff begins with, and those further on that change it. */
import { BEFORE, type Strip } from './cells.ts';
import { CLEFS, type Sign } from './glyphs.ts';
import { hitsOf, lookOf, type Hit, type Look } from './match.ts';

type Looks = Readonly<Record<Sign, Look>>;

const SIGNS = ['G', 'F'] as const;
/** The line each clef names, in squares under the staff's first line: it stays there when the clef gets smaller. */
const LINE = { G: 12, F: 4 } as const;
/**
 * How like its picture a clef is. From SURE on it is one: over 379 pages with 763 of them nothing else came so far.
 * What lies between the two may be one.
 */
const SURE = { G: 0.68, F: 0.75 } as const;
const MAYBE = { G: 0.62, F: 0.7 } as const;
/** A whole note on its line is like a bass clef but for the clef's lower end, of which every clef had more than half. */
const FOOT = 0.4;
/** At a staff's beginning a clef must stand, so that less is enough to say which. */
const FIRST = 0.5;

/** Each of the two ways clefs were cut. */
const LOOKS: readonly Looks[] = CLEFS.map(({ G, F }) => ({ G: lookOf(G, LINE.G), F: lookOf(F, LINE.F) }));

/** The clef a staff begins with; `sign` is null where none is like one. */
export interface First {
  readonly sign: Sign | null;
  /** The columns it stands in. */
  readonly from: number;
  readonly to: number;
}

/** A clef that changes the one before it. `sign` is null when it cannot be told whether one stands there. */
export interface Change {
  readonly at: number;
  readonly sign: Sign | null;
}

const likest = (strip: Strip, looks: Looks): (Hit & { readonly sign: Sign }) | undefined =>
  SIGNS.flatMap((sign) =>
    hitsOf(strip, looks[sign], { from: 1, to: 4 * BEFORE, sizes: [0.95], least: 0.25 })
      .slice(0, 1)
      .map((hit) => ({ ...hit, sign })),
  ).sort((a, b) => b.like - a.like)[0];

/** The first clef of every staff of a page, and how the page's clefs were cut: that of most of them. */
export function firstsOf(strips: readonly Strip[]): { readonly firsts: readonly First[]; readonly old: boolean } {
  const [today, before] = LOOKS.map((looks) => strips.map((strip) => likest(strip, looks)));
  const sum = (hits: typeof today = []): number =>
    hits.reduce((all, hit) => all + (hit !== undefined && hit.like > 0.6 ? hit.like : 0), 0);
  const old = sum(before) > sum(today);
  const firsts = ((old ? before : today) ?? []).map((hit): First =>
    hit === undefined || hit.like < FIRST
      ? { sign: null, from: 0, to: 0 }
      : { sign: hit.sign, from: hit.from, to: hit.to },
  );
  return { firsts, old };
}

/**
 * The clefs behind column `from` that change the one before. A clef that is there already says that a change was missed
 * since the last one that is known: what holds between the two cannot be told.
 */
export function changesOf(strip: Strip, first: Sign | null, from: number, old: boolean): Change[] {
  const looks = LOOKS[old ? 1 : 0];
  if (looks === undefined) return [];
  // Old plates have only large clefs.
  const sizes = old ? [0.9, 1] : [0.7, 0.8, 0.9, 1];
  const seen = SIGNS.flatMap((sign) =>
    hitsOf(strip, looks[sign], { from, to: strip.cols, sizes, least: 0.45 }).map((hit) => ({ ...hit, sign })),
  )
    .filter(({ like, foot, sign }) => like >= MAYBE[sign] && foot > FOOT)
    .sort((a, b) => b.like - SURE[b.sign] - (a.like - SURE[a.sign]));
  const clefs = seen.filter((hit, index) => !seen.slice(0, index).some((other) => Math.abs(other.from - hit.from) < 8));
  const changes: Change[] = [];
  let sign = first;
  let since = from;
  for (const clef of clefs.sort((a, b) => a.from - b.from)) {
    const sure = clef.like >= SURE[clef.sign];
    if (sure && clef.sign === sign) changes.push({ at: since, sign: null });
    if (sure || clef.sign !== sign) changes.push({ at: clef.from, sign: sure ? clef.sign : null });
    if (sure) since = clef.to;
    sign = sure ? clef.sign : sign;
  }
  return changes;
}
