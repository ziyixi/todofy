/** Reads a page of printed music: its systems and bars, in shares of the page's width so any size of it can use them. */
import { litOf } from './dark.ts';
import { even } from './even.ts';
import { carried, flatOf, same, type Way } from './flat.ts';
import { clear } from './clear.ts';
import { inkOf, type Grey, type Ink } from './ink.ts';
import { aloneOf, sidesOf, type Leaf } from './spread.ts';
import { bottomOf, lineAt, measureOf, stavesOf, topOf, type Staff } from './staves.ts';
import { systemsOf, type Box, type Clef, type Cut, type System } from './systems.ts';

type Place = readonly [x: number, y: number];

export interface StaffPlace {
  /** The first line's height in the middle of the staff, and the distance to the next line. */
  readonly y: number;
  readonly gap: number;
  /** Places on the first line from end to end, on a page that bends. Missing where it is level. */
  readonly bend?: readonly Place[];
}

/** All lengths are shares of the page's width; `y` counts from its top. */
export interface SystemPlace {
  readonly left: number;
  readonly right: number;
  readonly head: number;
  readonly cuts: readonly Cut[];
  readonly box: Box;
  readonly strange: readonly Box[];
  readonly staves: readonly StaffPlace[];
  /**
   * The brackets over its bars that may be a first or second ending, from the hook to where the line ends. Missing when
   * there is none, and on pages that were read before brackets were looked for.
   */
  readonly brackets?: readonly Span[];
  /**
   * For each staff the clef at its head, then those that change it, from left to right; `sign` is null where it could
   * not be told. Missing on pages that were read before clefs were looked for.
   */
  readonly clefs?: readonly Clef[];
  /** How many sharps the key at the head has, or flats below zero. Missing like `clefs`. */
  readonly key?: number;
}

export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface PagePlace {
  /** Height over width. */
  readonly ratio: number;
  /** How far the page leans, as a slope: 0 for a program's page, some thousandths for a scan. */
  readonly slope: number;
  /** Where the right one of two pages side by side begins. Missing where there is only one. */
  readonly gutter?: number;
  /** In the order they are played: those of a left page from the top down, then those of the right one. */
  readonly systems: readonly SystemPlace[];
}

const round = (value: number): number => Math.round(value * 1e5) / 1e5;
/** How many places are kept on a line that bends. */
const PLACES = 9;

function boxIn({ left, top, right, bottom }: Box, w: number, from: number): Box {
  return {
    left: round((left + from) / w),
    top: round(top / w),
    right: round((right + from) / w),
    bottom: round(bottom / w),
  };
}

/** `way` leads from what was read back to the picture, `from` is the first column of the page there. */
function placeOf(system: System, way: Way, w: number, from: number): SystemPlace {
  const [upper, lower] = [system.staves[0], system.staves.at(-1)];
  const half = upper === undefined || lower === undefined ? 0 : (topOf(upper) + bottomOf(lower)) / 2;
  const at = (x: number, y = half): number => round((way(x, y)[0] + from) / w);
  const staffOf = (staff: Staff): StaffPlace => {
    const x = (staff.left + staff.right) / 2;
    const [[, y], [, foot]] = [way(x, lineAt(staff, x, 0)), way(x, lineAt(staff, x, 4))];
    const gap = (foot - y) / 4;
    const line = Array.from({ length: PLACES }, (_, k): Place => {
      const along = staff.left + (k / (PLACES - 1)) * (staff.right - staff.left);
      const [right, down] = way(along, lineAt(staff, along, 0));
      return [round((right + from) / w), round(down / w)];
    });
    const isLevel = line.every(([, down]) => Math.abs(down - y / w) < gap / w / 8);
    return { y: round(y / w), gap: round(gap / w), ...(isLevel ? {} : { bend: line }) };
  };
  const brackets = system.brackets.map(({ left, right, top }): Span => ({ from: at(left, top), to: at(right, top) }));
  return {
    left: at(system.left),
    right: at(system.right),
    head: at(system.head.end),
    cuts: system.cuts.map((cut) => ({ ...cut, x: at(cut.x) })),
    box: boxIn(system.box, w, from),
    strange: system.strange.map((box) => boxIn(box, w, from)),
    staves: system.staves.map(staffOf),
    ...(brackets.length > 0 ? { brackets } : {}),
    clefs: system.head.clefs.map((clef) => ({ ...clef, x: at(clef.x) })),
    key: system.head.key,
  };
}

const middle = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;

/** What was read of a page; its places count from the column `from` of the picture. */
interface Page {
  readonly from: number;
  readonly staves: readonly Staff[];
  readonly systems: readonly System[];
  /** From a place on the flat page to that on the picture. */
  readonly way: Way;
}

function pageOf({ from, ink }: Leaf, measure = measureOf(ink)): Page {
  if (measure === null) return { from, staves: [], systems: [], way: same };
  const flat = flatOf(ink, measure);
  const staves = stavesOf(flat.ink, flat.trails);
  const systems =
    flat.way === same ? systemsOf(flat.ink, staves) : systemsOf(flat.ink, staves, (box) => carried(flat.way, box));
  return { from, staves, systems, way: flat.way };
}

/** How much a staff falls on the picture from its one end to the other. */
function slopeOf(staff: Staff, way: Way): number {
  if (way === same) return staff.slope;
  const [[x, y], [right, foot]] = [
    way(staff.left, lineAt(staff, staff.left, 0)),
    way(staff.right, lineAt(staff, staff.right, 0)),
  ];
  return (foot - y) / (right - x);
}

/** The page of a picture, or the two that lie side by side on it, each read as if it were alone. */
function pagesOf(picture: Ink, seen: number | undefined): Page[] {
  const measure = measureOf(picture);
  const gap = measure?.gaps[0];
  if (gap === undefined) return [pageOf({ from: 0, ink: picture }, null)];
  const ink = litOf(picture, gap);
  const sides = sidesOf(ink, gap, seen);
  if (sides !== null) {
    const [left, right] = [pageOf(sides[0]), pageOf(sides[1])];
    const ends = left.staves.some((staff) => left.way(staff.right, topOf(staff))[0] > right.from - 1.5 * gap);
    const begins = right.staves.some((staff) => right.way(staff.left, topOf(staff))[0] < 1.5 * gap);
    // Where staves go on to the edge on both sides, they were cut through: it is one page.
    const cut = seen === undefined && ends && begins;
    if (left.staves.length + right.staves.length > 0 && !cut) return [left, right];
  }
  const own = aloneOf(ink, gap);
  return [own === picture ? pageOf({ from: 0, ink: own }, measure) : pageOf({ from: 0, ink: own })];
}

/** The staves that show what they begin with. One that shows nothing counts against a reading: it may be none. */
const worthOf = (pages: readonly Page[]): number =>
  pages
    .flatMap(({ systems }) => systems)
    .flatMap(({ staves, head }) =>
      staves.map((_, index) => head.clefs.some(({ staff, sign }) => staff === index && sign !== null)),
    )
    .reduce((sum, known) => sum + (known ? 1 : -0.5), 0);

/**
 * A page in uneven light is read twice, as it is and evened: mostly the second shows more, but where a table is hardly
 * darker than the shadow on the page its edge is in the way.
 */
function readOf(grey: Grey, gutter: number | undefined): Page[] {
  const plain = (): Page[] => pagesOf(inkOf(clear(grey)), gutter);
  const lit = even(grey);
  if (lit === grey) return plain();
  const [first, second] = [plain(), pagesOf(inkOf(clear(lit)), gutter)];
  return worthOf(first) > worthOf(second) ? first : second;
}

/** `gutter` is where an earlier reading of the same picture found the two pages of a book parted. */
export function analyse(grey: Grey, gutter?: number): PagePlace {
  const pages = readOf(grey, gutter);
  // Two pages may lean differently: turned by the middle of both, each leans as little as one turn can make it.
  const slopes = pages
    .filter(({ staves }) => staves.length > 0)
    .map(({ staves, way }) => middle(staves.map((staff) => slopeOf(staff, way))));
  const slope = slopes.reduce((sum, each) => sum + each, 0) / Math.max(1, slopes.length);
  const [, right] = pages;
  return {
    ratio: round(grey.h / grey.w),
    slope: round(slope),
    ...(right === undefined ? {} : { gutter: round(right.from / grey.w) }),
    systems: pages.flatMap(({ from, systems, way }) => systems.map((system) => placeOf(system, way, grey.w, from))),
  };
}
