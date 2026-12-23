import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SheetPage } from '../paper/read.ts';
import { scoreOf, type Score } from '../score.ts';
import { pageOf } from '../test/pieces.ts';
import { Stage } from './stage.ts';
import type { Strips } from './strips.ts';

const strips = {
  row: () => Promise.resolve(document.createElement('canvas')),
  forget: () => undefined,
} as unknown as Strips;

const size = { width: 1160, height: 640 };
beforeEach(() => {
  Object.assign(size, { width: 1160, height: 640 });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => size.width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => size.height);
});

/** A piece with a system of three bars on every half of the screen. */
function open(systems: number, bar = 0): Stage {
  const pages: SheetPage[] = Array.from({ length: systems / 2 }, () => pageOf([0.2, 0.6]));
  const stage = new Stage(scoreOf(pages), strips);
  stage.lay(1, null, bar);
  return stage;
}

/** The halves on the screen from above, by their first bar; what comes next in brackets. */
function seen(stage: Stage): (number | string)[] {
  const all = Array.from({ length: stage.panes }, (_, k) => 3 * k);
  return [...stage.root.children].flatMap((slot) => {
    if (!(slot instanceof HTMLElement) || slot.hidden) return [];
    const bar = all.find((first) => {
      stage.light([first]);
      return slot.querySelector('.lit') !== null;
    });
    stage.light([]);
    return [slot.dataset['next'] === 'yes' ? `(${String(bar)})` : (bar ?? 'nothing')];
  });
}

describe('the two halves', () => {
  it('change only where the eyes have left', () => {
    const stage = open(6);
    expect(seen(stage)).toEqual([0, '(3)']);
    stage.turn(1);
    expect(seen(stage)).toEqual(['(6)', 3]);
    stage.turn(1);
    expect(seen(stage)).toEqual([6, '(9)']);
    stage.turn(-1);
    expect(seen(stage)).toEqual(['(6)', 3]);
  });

  it('keep the end of the piece on the screen, and promise nothing after it', () => {
    const stage = open(4);
    for (let k = 0; k < 6; k++) stage.turn(1);
    expect(seen(stage)).toEqual([6, 9]);
    const page = open(2);
    page.turn(1);
    expect(seen(page)).toEqual([0, 3]);
    expect(seen(open(2, 4))).toEqual([0, 3]);
  });

  it('begin at the top wherever the piece is opened, or a jump leads', () => {
    expect(seen(open(8, 4))).toEqual([3, '(6)']);
    const stage = open(8);
    stage.reach(16);
    expect(seen(stage)).toEqual([15, '(18)']);
    // What stands there already stays.
    stage.reach(18);
    expect(seen(stage)).toEqual(['(21)', 18]);
  });

  it('begin again when the piece is opened anew at its end, and only then', () => {
    const anew = (bar: number): Stage => {
      const stage = open(8);
      stage.lay(1, null, bar, true);
      return stage;
    };
    expect([seen(anew(22)), anew(22).bar]).toEqual([[0, '(3)'], 0]);
    // Each page is a movement that counts from 1.
    const pages = Array.from({ length: 4 }, () => ({ ...pageOf([0.2, 0.6]), numbers: [[], [4]] }));
    const of = (score: Score, bar: number): number => {
      const stage = new Stage(score, strips);
      stage.lay(1, null, bar, true);
      return stage.bar;
    };
    expect([22, 10, 7].map((bar) => of(scoreOf(pages), bar))).toEqual([18, 6, 7]);
    // Where another one begins on the same half, that may be the one being learnt.
    expect(of({ ...scoreOf(pages), begins: [0, 5] }, 3)).toBe(3);
    expect([seen(anew(19)), anew(19).bar]).toEqual([[18, '(21)'], 19]);
  });

  it('show early where a repeat goes back to', () => {
    const stage = open(8);
    stage.reach(9, [9, 10, 11, 0, 1, 2, 3]);
    expect(seen(stage)).toEqual(['(0)', 9]);
    stage.reach(0, [0, 1, 2, 3]);
    expect(seen(stage)).toEqual([0, '(3)']);
    // Back by one half: then nothing comes after the repeat any more, and nothing is promised.
    stage.reach(21, [21, 22, 23, 18]);
    expect(seen(stage)).toEqual([21, '(18)']);
    stage.reach(23);
    expect(seen(stage)).toEqual([21, 18]);
  });
});

it('tells what is played without a turn: a passage, and what is on the screen to its last bar', () => {
  const bars = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, k) => from + k);
  expect(open(2).still).toEqual(bars(0, 5));
  expect(open(2, 4).still).toEqual(bars(0, 5));
  expect([open(4).still, open(4, 7).still]).toEqual([null, null]);
  const stage = open(4);
  stage.lay(1, [4, 7], 4);
  expect(stage.still).toEqual(bars(4, 7));
  // Each page is a movement: whole while its upper half is played, and then the next one takes that half.
  const pages = Array.from({ length: 2 }, () => ({ ...pageOf([0.2, 0.6]), numbers: [[], [4]] }));
  const movements = new Stage(scoreOf(pages), strips);
  movements.lay(1, null, 0);
  const all = [movements.still];
  for (let k = 0; k < 3; k++) {
    movements.turn(1);
    all.push(movements.still);
  }
  expect(all).toEqual([bars(0, 5), null, bars(6, 11), bars(6, 11)]);
});

it('comes back to the same bar when the iPad is turned and turned back', () => {
  const stage = open(8);
  stage.reach(10);
  const before = seen(stage);
  for (let k = 0; k < 3; k++) {
    Object.assign(size, { width: 800, height: 1600 });
    stage.resize();
    expect(stage.bars).toContain(10);
    Object.assign(size, { width: 1160, height: 640 });
    stage.resize();
  }
  expect([seen(stage), stage.bar]).toEqual([before, 10]);
  stage.turn(1);
  expect(stage.bar).toBe(12);
});

it('fades two staves of four for one hand, and one of two', () => {
  /** How much of the row is pale for the left hand, by its staves. */
  const faded = (tops: readonly number[]): number => {
    const page = pageOf([0.2]);
    const staves = tops.map((y) => ({ y, gap: 0.008 }));
    const systems = page.systems.map((system) => ({
      ...system,
      box: { ...system.box, top: 0.2, bottom: 0.5 },
      staves,
    }));
    const stage = new Stage(scoreOf([{ ...page, systems }]), strips);
    stage.lay(1, null, 0);
    stage.shownHands = 'left';
    const row = stage.root.querySelector<HTMLElement>('.row');
    const veil = stage.root.querySelector<HTMLElement>('.veil');
    return 0.2 + (0.3 * Number.parseFloat(veil?.style.height ?? '')) / Number.parseFloat(row?.style.height ?? '');
  };
  expect(faded([0.2, 0.3])).toBeCloseTo(0.266, 2);
  expect(faded([0.2, 0.27, 0.34, 0.41])).toBeCloseTo(0.321, 2);
  // A voice over the piano: the left hand has the lowest one.
  expect(faded([0.2, 0.3, 0.4])).toBeCloseTo(0.366, 2);
});
