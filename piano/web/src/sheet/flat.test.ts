import { describe, expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse, type SystemPlace } from './analyse.ts';
import { flatOf, same } from './flat.ts';
import { inkOf } from './ink.ts';
import { measureOf } from './staves.ts';

/** Four systems for the piano, a pedal mark deep under each. */
function drawn(bars: readonly (readonly number[])[]): Page {
  const page = new Page(1500);
  bars.forEach((cuts, index) => {
    const lines = page.grand(130 + 340 * index);
    const starts = [lines.left + 5 * page.gap, ...cuts];
    starts.forEach((x, k) => page.notes(lines, x, cuts[k] ?? lines.right));
    for (const x of [...cuts, lines.right - 2]) page.bar(x, lines);
    page.word(500, 130 + 340 * index + 18 * page.gap, 3);
  });
  return page;
}

const left = drawn([[400, 720], [560], [330, 560, 800], [480, 760]]);
const right = drawn([[380, 640, 860], [600], [420, 740], [560]]);

/** The staves of each system and its bars, in points of the page's picture. */
const seen = (systems: readonly SystemPlace[], w: number): number[][] =>
  systems.map(({ staves, cuts }) => [staves.length, ...cuts.map(({ x }) => Math.round(x * w))]);

/** As many systems with as many staves and bars, each within some points of where it was drawn. */
function alike(found: readonly number[][], page: Page, play: number, from = 0): void {
  const drawnAt = seen(analyse(page.grey).systems, page.w);
  expect(found.map((system) => system.length)).toEqual(drawnAt.map((system) => system.length));
  drawnAt.forEach(([staves = 0, ...cuts], k) => {
    expect(found[k]?.[0]).toBe(staves);
    cuts.forEach((x, cut) => expect(Math.abs((found[k]?.[cut + 1] ?? 0) - from - x)).toBeLessThan(play));
  });
}

// Whole pages are read here, many times over: a busy machine takes longer than the usual five seconds.
describe('a page that was photographed', { timeout: 60_000 }, () => {
  it('may bend down or up in the middle', () => {
    for (const bow of [30, 60, -30, -60]) {
      const { systems } = analyse(left.photographed({ bow }).grey);
      alike(seen(systems, left.w), left, 8);
    }
  });

  it('tells how high a line lies along the staff, where it bends', () => {
    const { systems } = analyse(left.photographed({ bow: 60 }).grey);
    const [, , middle = [0, 0], , end = [0, 0]] = (systems[1]?.staves[0]?.bend ?? []).filter((_, k) => k % 2 === 0);
    expect(Math.abs(middle[1] - end[1]) * left.w).toBeGreaterThan(20);
    expect(analyse(left.grey).systems.every(({ staves }) => staves.every(({ bend }) => bend === undefined))).toBe(true);
  });

  it('may bend more at its foot than at its head', () => {
    alike(seen(analyse(left.photographed({ bow: 20, more: 20 }).grey).systems, left.w), left, 8);
  });

  it('may be seen aslant: barlines lean out to both sides', () => {
    // What is told of a barline is where it crosses the middle of its system: wide of there at the head and the foot.
    alike(seen(analyse(left.photographed({ aslant: 0.1 }).grey).systems, left.w), left, 30);
    alike(seen(analyse(left.photographed({ aslant: -0.1, bow: 25 }).grey).systems, left.w), left, 30);
  });

  it('has each system whole in its box, and tells the ink of its neighbours that comes into it', () => {
    const page = left.photographed({ bow: 95 });
    const { systems } = analyse(page.grey);
    expect(systems).toHaveLength(4);
    systems.slice(0, 3).forEach(({ box, strange }, index) => {
      const top = 130 + 340 * index;
      // The ends of its first line, and the pedal mark under the middle of its last one.
      expect(box.top * page.w).toBeLessThan(top + 25);
      expect(box.bottom * page.w).toBeGreaterThan(top + 19 * page.gap + 85);
      // There the next system begins at both sides.
      expect(box.bottom * page.w).toBeGreaterThan(top + 340 + 22);
      for (const x of [100, 1030])
        expect(strange.some((mark) => mark.left * page.w < x && mark.right * page.w > x)).toBe(true);
    });
  });

  it('may lie beside another one that bends its own way', () => {
    const both = left.photographed({ bow: 35 }).beside(right.photographed({ bow: -25, more: 10 }), { shadow: 30 });
    const { systems, gutter = 0 } = analyse(both.grey);
    const [here, there] = [systems.filter((one) => one.left < gutter), systems.filter((one) => one.left > gutter)];
    alike(seen(here, both.w), left, 10);
    alike(seen(there, both.w), right, 10, left.w);
  });
});

describe('a system whose lines bend where they begin', { timeout: 60_000 }, () => {
  it('begins there and not at the bend, though the rest of the page is straight', () => {
    const page = new Page(1500);
    for (const top of [160, 560, 960]) {
      const lines = { tops: [top, top + 11 * page.gap], left: 80, right: 1040 };
      for (const [k, staff] of lines.tops.entries()) {
        const sign = k === 0 ? 'G' : 'F';
        page.staff(staff);
        page.sign(sign, 95, staff).key(-5, 140, staff, sign);
      }
      page.bar(80, lines).notes(lines, 240, 1000).bar(560, lines).bar(1038, lines);
    }
    const bent = new Page(1500);
    for (let x = 0; x < bent.w; x++) {
      const by = Math.round(28 * Math.min(1.3, Math.max(0, 320 - x) / 240) ** 2);
      for (let y = 0; y < bent.h; y++) {
        const from = y < 900 ? y : y - by;
        bent.data[y * bent.w + x] = page.data[from * bent.w + x] ?? 255;
      }
    }
    const lefts = analyse(bent.grey).systems.map(({ left: at }) => Math.round(at * bent.w));
    expect(lefts).toHaveLength(3);
    for (const at of lefts) expect(Math.abs(at - 80)).toBeLessThan(5);
  });
});

describe('a page that is straight', { timeout: 60_000 }, () => {
  it('stays what it is, to the point, also where it leans or was scanned with a shadow', () => {
    const plain = new Page(1500).word(300, 300, 20, 34);
    for (const page of [left, left.leaning(0.012), left.shaded(), plain]) {
      const ink = inkOf(page.grey);
      const measure = measureOf(ink);
      if (measure === null) continue;
      const sheet = flatOf(ink, measure);
      expect(sheet.ink).toBe(ink);
      expect(sheet.way).toBe(same);
    }
  });
});

it('takes no strokes that all stand at one place for perspective: chords without barlines, leaning a little', () => {
  const page = new Page(1500);
  for (let k = 0; k < 4; k++) {
    const { tops } = page.grand(130 + 340 * k);
    for (const top of tops) for (let x = 200; x < 1000; x += 90) page.oval(x, top + 2 * page.gap, 9, 6);
  }
  const { systems } = analyse(page.leaning(0.004).grey);
  expect(systems.map(({ staves }) => staves.length)).toEqual([2, 2, 2, 2]);
});
