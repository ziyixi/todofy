import { describe, expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse, type SystemPlace } from './analyse.ts';
import { inkOf } from './ink.ts';
import { aloneOf, sidesOf } from './spread.ts';

/** A system for the piano with notes in its bars, and a repeat that closes at its end when it is `closed`. */
function piano(page: Page, top: number, bars: readonly number[], closed = false): void {
  const lines = page.grand(top);
  [lines.left + 5 * page.gap, ...bars].forEach((x, index) => page.notes(lines, x, bars[index] ?? lines.right - 40));
  for (const x of bars) page.bar(x, lines);
  if (closed) page.repeat(lines.right - 2, lines, -1);
  else page.bar(lines.right - 2, lines);
}

const left = new Page(1500);
piano(left, 160, [400, 700]);
piano(left, 560, [560], true);
piano(left, 960, [330, 560, 800]);
const right = new Page(1500);
piano(right, 230, [380, 560, 800]);
piano(right, 700, [600]);

/** The systems of a page in points of its picture, from the column on where it begins. */
const seen = (systems: readonly SystemPlace[], w: number, from = 0): string[] =>
  systems.map(({ staves, cuts }) =>
    [
      staves.length,
      ...cuts.map(({ x, closes }) => `${String(Math.round((x * w - from) / 8))}${closes ? ')' : ''}`),
    ].join(' '),
  );
const alone = (page: Page): string[] => seen(analyse(page.grey).systems, page.w);

/** What is read of the two halves of a picture, each as if it were a page of its own. */
function halves(page: Page): readonly [string[], string[]] {
  const { systems, gutter = 0 } = analyse(page.grey);
  const first = systems.findIndex((system) => system.left > gutter);
  const at = first < 0 ? systems.length : first;
  return [seen(systems.slice(0, at), page.w), seen(systems.slice(at), page.w, left.w)];
}

// Whole pages are read here, many times over: a busy machine takes longer than the usual five seconds.
describe('two pages side by side', { timeout: 60_000 }, () => {
  it('are read one after the other, each as if it were alone', () => {
    const { gutter = 0 } = analyse(left.beside(right).grey);
    expect(gutter).toBeCloseTo(0.5, 1);
    expect(halves(left.beside(right))).toEqual([alone(left), alone(right)]);
    expect(halves(left.beside(right, { lower: 90 }))).toEqual([alone(left), alone(right)]);
  });

  it('keep everything on their own side', () => {
    const { systems, gutter = 0 } = analyse(left.beside(right).grey);
    for (const { left: from, right: to, box, strange } of systems)
      for (const part of [{ left: from, right: to }, box, ...strange])
        expect(from < gutter ? part.right <= gutter : part.left >= gutter).toBe(true);
  });

  it('may have the shadow of the fold between them', () => {
    expect(halves(left.beside(right, { shadow: 40 }))).toEqual([alone(left), alone(right)]);
  });

  it('may have specks along the fold, and barlines that end beside it', () => {
    const page = left.beside(right);
    for (let y = 90; y < page.h - 90; y += 17) page.fill(left.w - 2 + (y % 3), y, left.w + 1 + (y % 3), y + 5);
    expect(halves(page)).toEqual([alone(left), alone(right)]);
  });

  it('are parted where an earlier look found the fold when this one shows no paper there', () => {
    const page = left.beside(right);
    for (let y = 0; y < page.h; y += 40) page.fill(left.w - 58, y, left.w + 78, y + 6);
    const ink = inkOf(page.grey);
    expect(sidesOf(ink, page.gap)).toBeNull();
    expect(sidesOf(ink, page.gap, 0.5)?.map(({ from, ink: { w } }) => [from, w])).toEqual([
      [0, left.w],
      [left.w, right.w],
    ]);
    expect(analyse(page.grey).gutter).toBeUndefined();
    expect(analyse(page.grey, 0.5).gutter).toBe(0.5);
  });

  it('may lie on a dark table that shows above and below them', () => {
    const page = left.beside(right);
    page.fill(0, 0, page.w, 112).fill(0, page.h - 112, page.w, page.h);
    expect(halves(page)).toEqual([alone(left), alone(right)]);
  });

  it('may lean differently: the picture is turned by the middle of both', () => {
    const page = left.leaning(0.009).beside(right.leaning(-0.004));
    expect(halves(page).map((systems) => systems.length)).toEqual([3, 2]);
    expect(analyse(page.grey).slope).toBeCloseTo(0.0025, 3);
  });

  it('may be a page of music and one without, on either side', () => {
    const title = new Page(1500).word(300, 300, 20, 34).word(420, 380, 12, 18);
    title.fill(250, 600, 850, 604).fill(250, 1100, 850, 1104);
    for (const other of [title, new Page(1500)]) {
      expect(halves(left.beside(other))).toEqual([alone(left), []]);
      expect(halves(other.beside(right))).toEqual([[], alone(right)]);
    }
  });
});

describe('one page of an open book, with a strip of the other one beside it', { timeout: 60_000 }, () => {
  it('is read as if it were alone', () => {
    for (const shadow of [0, 30])
      for (const wide of [200, 300, 380]) {
        const { w } = left;
        const [before, after] = [
          left.part(w - wide, w).beside(right, { shadow }),
          left.beside(right.part(0, wide), { shadow }),
        ];
        expect(seen(analyse(before.grey).systems, before.w, wide)).toEqual(alone(right));
        expect(seen(analyse(after.grey).systems, after.w)).toEqual(alone(left));
      }
  });

  it('keeps staves that the edge of the picture cuts off where nothing else is', () => {
    const page = left.part(0, 900);
    expect(analyse(page.grey).systems.map(({ staves }) => staves.length)).toEqual([2, 2, 2]);
    const ink = inkOf(page.grey);
    expect(aloneOf(ink, left.gap)).toBe(ink);
  });
});

describe('one page', { timeout: 60_000 }, () => {
  const wide = (): Page => new Page(900, 1500);
  const gutter = (page: Page): number | undefined => analyse(page.grey).gutter;

  it('may be wider than high', () => {
    const page = wide();
    piano(page, 160, [560, 1000]);
    piano(page, 560, [740]);
    expect(gutter(page)).toBeUndefined();
    expect(analyse(page.grey).systems).toHaveLength(2);
  });

  it('may have a system that is set in two parts', () => {
    const page = wide();
    page.grand(160, { right: 640 });
    page.grand(160, { left: 820 });
    piano(page, 560, [740]);
    expect(gutter(page)).toBeUndefined();
  });

  it('may have short examples side by side, with words between them', () => {
    const page = wide();
    for (const top of [160, 560]) {
      page.grand(top, { right: 600 });
      page.grand(top, { left: 900 });
      page.word(620, top + 80, 24);
    }
    expect(gutter(page)).toBeUndefined();
  });

  it('that is higher than wide is never parted', () => {
    const page = new Page(1500);
    for (const top of [160, 560, 960]) {
      page.grand(top, { right: 480 });
      page.grand(top, { left: 620 });
    }
    expect(gutter(page)).toBeUndefined();
  });

  it('without any staff has no gutter', () => {
    expect(gutter(wide().word(200, 200, 20, 30))).toBeUndefined();
    expect(gutter(wide())).toBeUndefined();
  });
});
