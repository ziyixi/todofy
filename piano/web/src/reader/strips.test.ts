import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Placed } from '../layout.ts';
import type { SheetPage } from '../paper/read.ts';
import type { Source } from '../paper/source.ts';
import { scoreOf } from '../score.ts';
import { pageOf } from '../test/pieces.ts';
import { Strips } from './strips.ts';

/** The systems in the order they are drawn, by where they begin on their page. */
const order = vi.hoisted((): number[] => []);
// jsdom has no canvas: only the order is looked at.
vi.mock('../paper/source.ts', () => ({
  partOf: (_: unknown, _page: number, { box }: { box: { top: number } }) => {
    order.push(box.top);
    const nothing = (): void => undefined;
    return Promise.resolve({
      canvas: { width: 1, height: 1 },
      setTransform: nothing,
      clearRect: nothing,
      getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
      putImageData: nothing,
    });
  },
}));

beforeEach(() => {
  order.length = 0;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

/** A page of these systems, each of one staff: its clef, then where another begins. */
function page(clefs: readonly (readonly ['G' | 'F', ('G' | 'F')?])[]): SheetPage {
  const plain = pageOf(clefs.map((_, k) => 0.1 + k * 0.2));
  return {
    ...plain,
    systems: plain.systems.map((system, k) => {
      const [first = 'G', then] = clefs[k] ?? [];
      const own = { staff: 0, x: system.left, sign: first };
      const staves = system.staves.slice(0, 1);
      return { ...system, staves, key: 0, clefs: then === undefined ? [own] : [own, { staff: 0, x: 0.3, sign: then }] };
    }),
  };
}

describe('a row that begins inside a system', () => {
  it('has the clef it copies from another system drawn before the rows after it', async () => {
    const score = scoreOf([page([['G', 'F'], ['F'], ['F'], ['F']])]);
    const strips = new Strips({} as Source, score);
    const row = (system: number, headed: boolean): Placed => ({
      ...{ system, first: 0, last: 0, from: headed ? 0.5 : 0.1, to: 0.9, headed },
      ...{ scale: 100, top: 0, height: 10, start: headed ? 10 : 0 },
    });
    const tops = score.systems.map(({ place }) => place.box.top);
    await Promise.all([strips.row(row(0, true), 1), strips.row(row(2, false), 1), strips.row(row(3, false), 1)]);
    expect(order.map((top) => tops.indexOf(top))).toEqual([0, 1, 2, 3]);
  });

  it('takes the clef from where the staff lies at the head of a page that bends, and sets it to where the row goes on', async () => {
    const flat = page([['G']]);
    // At its head the staff lies two spaces lower than at the row, which begins in the middle of the page.
    const bend = [0.1, 0.3, 0.5, 0.7, 0.9].map((x) => [x, x < 0.4 ? 0.116 : 0.1] as const);
    const systems = flat.systems.map((system) => ({
      ...system,
      staves: system.staves.map((staff) => ({ ...staff, bend })),
    }));
    const windows = async (one: SheetPage): Promise<number[][]> => {
      const drawn: number[][] = [];
      const context = {
        drawImage: (_: unknown, ...[, y, , h, , top]: number[]) => drawn.push([y ?? 0, h ?? 0, top ?? 0]),
      };
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as null);
      const row = { system: 0, first: 1, last: 2, from: 0.5, to: 0.9, headed: true, start: 100 };
      await new Strips({} as Source, scoreOf([one])).row({ ...row, scale: 1000, top: 0, height: 160 }, 1);
      return drawn;
    };
    const [brace, clef] = await windows(flat);
    const [bent, sunk] = await windows({ ...flat, systems });
    // Both are taken two spaces of eight points lower, and drawn where those of a flat page are.
    expect([bent?.[0], bent?.[2]]).toEqual([(brace?.[0] ?? 0) + 16, brace?.[2]]);
    expect([sunk?.[0], sunk?.[2]]).toEqual([(clef?.[0] ?? 0) + 16, clef?.[2]]);
  });
});
