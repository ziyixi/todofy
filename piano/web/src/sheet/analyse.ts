/** Reads a page of printed music: its systems and bars, in shares of the page's width so any size of it can use them. */
import { inkOf, type Grey } from './ink.ts';
import { measureOf, stavesOf, topOf, type Staff } from './staves.ts';
import { systemsOf, type Box, type Cut, type System } from './systems.ts';

export interface StaffPlace {
  /** The first line's height in the middle of the staff, and the distance to the next line. */
  readonly y: number;
  readonly gap: number;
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
  readonly systems: readonly SystemPlace[];
}

const round = (value: number): number => Math.round(value * 1e5) / 1e5;

function boxIn({ left, top, right, bottom }: Box, w: number): Box {
  return { left: round(left / w), top: round(top / w), right: round(right / w), bottom: round(bottom / w) };
}

function placeOf(system: System, w: number): SystemPlace {
  const staff = (line: Staff): StaffPlace => ({ y: round(topOf(line) / w), gap: round(line.gap / w) });
  const brackets = system.brackets.map(({ left, right }): Span => ({ from: round(left / w), to: round(right / w) }));
  return {
    left: round(system.left / w),
    right: round(system.right / w),
    head: round(system.head / w),
    cuts: system.cuts.map((cut) => ({ ...cut, x: round(cut.x / w) })),
    box: boxIn(system.box, w),
    strange: system.strange.map((box) => boxIn(box, w)),
    staves: system.staves.map(staff),
    ...(brackets.length > 0 ? { brackets } : {}),
  };
}

const middle = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;

export function analyse(grey: Grey): PagePlace {
  const ink = inkOf(grey);
  const measure = measureOf(ink);
  const staves = measure === null ? [] : stavesOf(ink, measure);
  const slope = Math.round(middle(staves.map((staff) => staff.slope)) * 1e5) / 1e5;
  return {
    ratio: round(grey.h / grey.w),
    slope,
    systems: systemsOf(ink, staves).map((system) => placeOf(system, grey.w)),
  };
}
