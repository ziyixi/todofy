import { describe, expect, it } from 'vitest';
import { Page, type Lines } from '../test/page.ts';
import { analyse, type SystemPlace } from './analyse.ts';
import type { Sign } from './glyphs.ts';

const GAP = 14;

interface Drawn {
  readonly signs?: readonly Sign[];
  /** Sharps, or flats below zero. */
  readonly key?: number;
}

/** Two staves with these clefs and this key at their head, notes and three bars behind them. */
function piano(page: Page, top: number, { signs = ['G', 'F'], key = 0 }: Drawn = {}): Lines {
  const lines: Lines = { tops: [top, top + 11 * GAP], left: 80, right: 1040 };
  lines.tops.forEach((each, staff) => {
    page.staff(each, lines.left, lines.right);
    const sign = signs[staff];
    if (sign !== undefined) page.sign(sign, 90, each).key(key, 134, each, sign);
  });
  page.fill(lines.left, top, lines.left + 2, top + 15 * GAP + 2);
  for (const [from, to] of [
    [140 + Math.abs(key) * GAP, 440],
    [440, 740],
    [740, 1038],
  ] as const)
    page.notes(lines, from, to).bar(to, lines);
  return lines;
}

function systemsOf(page: Page): readonly SystemPlace[] {
  return analyse(page.grey).systems;
}

function only(page: Page): SystemPlace {
  const [system, ...others] = systemsOf(page);
  expect(others).toEqual([]);
  if (system === undefined) throw new Error('no system');
  return system;
}

/** The clefs of a staff in their order: the sign, and where it stands in tens of points of the page. */
const clefsOf = (page: Page, staff: number, { clefs = [] } = only(page)): string[] =>
  clefs
    .filter((clef) => clef.staff === staff)
    .map(({ sign, x }) => `${sign ?? '?'}${String(Math.round((x * page.w) / 10))}`);

/** Takes the notes off a piece of a staff and puts a clef there. */
function change(page: Page, sign: Sign, x: number, top: number, size = 0.8): void {
  page.fill(x - GAP, top - 4 * GAP, x + 3 * GAP, top + 8 * GAP, 255).staff(top, x - GAP, x + 3 * GAP);
  page.sign(sign, x, top, size);
}

describe('the head of a system', () => {
  it.each([
    [0, 124, 150],
    [1, 146, 164],
    [4, 188, 206],
    [7, 230, 248],
    [-1, 144, 162],
    [-3, 172, 190],
    [-6, 214, 232],
  ])('ends behind the clefs and a key of %i', (key, from, to) => {
    const page = new Page();
    piano(page, 200, { key });
    const system = only(page);
    expect(system.key).toBe(key);
    expect(system.head * page.w).toBeGreaterThan(from);
    expect(system.head * page.w).toBeLessThan(to);
  });

  it('is found where notes and slurs leave no clear space behind it', () => {
    const page = new Page();
    const { tops } = piano(page, 200, { key: 2 });
    const [upper = 0, lower = 0] = tops;
    page
      .slur(150, 420, upper + 2 * GAP, 30)
      .note(168, lower, 3)
      .note(180, upper, 6, 'down')
      .note(190, lower, 5);
    const { head, key } = only(page);
    expect(key).toBe(2);
    expect(head * page.w).toBeGreaterThan(158);
    expect(head * page.w).toBeLessThan(180);
  });

  it('tells which clef each staff begins with, and none where it is like neither', () => {
    const page = new Page();
    piano(page, 200, { signs: ['F', 'G'] });
    expect([0, 1].map((staff) => clefsOf(page, staff))).toEqual([['F9'], ['G9']]);
    const other = new Page();
    const [, lower = 0] = piano(other, 200, { signs: ['G'] }).tops;
    // The two strokes that stand before drums.
    for (const x of [100, 112]) other.fill(x, lower + GAP, x + 6, lower + 3 * GAP);
    expect(clefsOf(other, 0)).toEqual(['G9']);
    expect(clefsOf(other, 1).map((clef) => clef.slice(0, 1))).toEqual(['?']);
  });

  it('is as wide as those of the other systems where no clef can be told', () => {
    const page = new Page(1300);
    piano(page, 120, { key: -2 });
    piano(page, 500, { key: -2 });
    piano(page, 880, { signs: [] });
    const [first, , last] = systemsOf(page);
    expect(last?.clefs?.map(({ sign }) => sign)).toEqual([null, null]);
    expect(last?.head).toBeCloseTo(first?.head ?? 0, 2);
  });
});

describe('a key', () => {
  it('that is badly printed is told where the next system shows the same one', () => {
    const worn = (page: Page): Page => {
      // Four rows of every ten did not print.
      for (const top of piano(page, 150, { key: 2 }).tops)
        for (let y = top - 30; y < top + 80; y += 10) page.fill(133, y, 163, y + 4, 255);
      return page;
    };
    expect(only(worn(new Page())).key).toBe(0);
    const page = worn(new Page(1000));
    piano(page, 600, { key: 2 });
    expect(systemsOf(page).map(({ key }) => key)).toEqual([2, 2]);
  });

  it('of one flat is not made up from the figure of a time', () => {
    const page = new Page();
    const lines = page.staff(200);
    page.sign('G', 90, 200).notes(lines, 190, 440).bar(440, lines).notes(lines, 440, 1038).bar(1038, lines);
    page
      .fill(144, 200, 148, 200 + 4 * GAP)
      .fill(140, 252, 152, 256)
      .stroke(138, 212, 146, 204, 3);
    expect(only(page).key).toBe(0);
  });
});

describe('a clef further on', () => {
  it('is told with its staff and place, and so is the one that changes it back', () => {
    const page = new Page();
    const [upper = 0, lower = 0] = piano(page, 200, { key: 1 }).tops;
    change(page, 'G', 400, lower);
    change(page, 'F', 860, lower, 0.7);
    expect(clefsOf(page, 0)).toEqual(['G9']);
    expect(clefsOf(page, 1)).toEqual(['F9', 'G40', 'F86']);
    change(page, 'F', 600, upper);
    expect(clefsOf(page, 0)).toEqual(['G9', 'F60']);
  });

  it('is found on shaded paper and on a page that leans a little', () => {
    const page = new Page();
    const [, lower = 0] = piano(page, 200).tops;
    change(page, 'G', 400, lower);
    expect(clefsOf(page.shaded(), 1)).toEqual(['F9', 'G40']);
    expect(clefsOf(page.leaning(0.001), 1)).toEqual(['F9', 'G40']);
  });

  it('is never made up from notes, rests and accidentals', () => {
    const page = new Page(1300);
    [120, 500, 880].forEach((top, k) => {
      const lines = piano(page, top, { key: k - 1 });
      for (const each of lines.tops)
        page
          .key(1, 520, each, 'G')
          .key(-1, 610, each, 'F')
          .rest(690, each)
          .oval(820, each + GAP, 9, 7)
          .oval(823, each + 2 * GAP, 9, 7);
    });
    for (const { clefs = [] } of systemsOf(page)) expect(clefs.map(({ sign }) => sign)).toEqual(['G', 'F']);
  });

  it('is never made up from a whole note on the line that a bass clef names', () => {
    const page = new Page();
    const [upper = 0] = piano(page, 200).tops;
    const y = upper + GAP + 1;
    page.fill(500, upper - 4 * GAP, 700, upper + 8 * GAP, 255).staff(upper, 500, 700);
    page.oval(620, y, 11, 7);
    for (let row = -5; row <= 5; row++) page.fill(617, y + row, 623, y + row + 1, 255);
    expect(clefsOf(page, 0)).toEqual(['G9']);
  });

  it('that is there already says that one before it was not seen: nothing is known in between', () => {
    const page = new Page();
    const [, lower = 0] = piano(page, 200).tops;
    change(page, 'F', 700, lower);
    const [first, unknown, again] = clefsOf(page, 1);
    expect([first, again]).toEqual(['F9', 'F70']);
    expect(unknown?.slice(0, 1)).toBe('?');
  });
});

it('a repeat sign behind the time opens the first bar and ends none', () => {
  const page = new Page();
  const lines = piano(page, 200, { key: 1 });
  const [upper = 0, lower = 0] = lines.tops;
  page.fill(160, upper - 3 * GAP, 236, lower + 8 * GAP, 255);
  for (const top of lines.tops) {
    page.staff(top, 160, 236);
    // The figures of a time, as tall as the staff.
    page.fill(174, top, 178, top + 4 * GAP).fill(168, top + 1.5 * GAP, 184, top + 1.8 * GAP);
  }
  page.repeat(200, lines, 1);
  const { cuts } = only(page);
  expect(cuts).toHaveLength(4);
  expect(cuts.map(({ opens }) => opens)).toEqual([true, false, false, false]);
});

it('the thin lines and dots of a repeat sign behind the key are not one more flat', () => {
  const page = new Page();
  const lines = piano(page, 200, { key: -1 });
  for (const top of lines.tops) page.fill(142, top - 3 * GAP, 236, top + 8 * GAP, 255).staff(top, 142, 236);
  page.bar(151, lines).bar(158, lines);
  for (const top of lines.tops) for (const line of [1.5, 2.5]) page.oval(166, top + line * GAP + 1, 3, 3);
  const { key, head, cuts } = only(page);
  expect(key).toBe(-1);
  expect(head * page.w).toBeLessThan(151);
  expect(cuts.map(({ opens }) => opens)).toEqual([true, false, false, false]);
});
