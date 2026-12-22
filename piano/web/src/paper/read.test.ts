import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageOf } from '../test/pieces.ts';
import type { Grey } from '../sheet/ink.ts';
import { readPages, type SheetPage } from './read.ts';
import type { Pose, Source } from './source.ts';

/** How often each page was turned until it stands, and how it was drawn. */
let lying: number[] = [];
let drawn: Pose[] = [];
/** Where two pages are parted on the pictures, how wide each was drawn, and what was said of it to the reader. */
let gutter: number | undefined;
let asked: (readonly [number, number | undefined])[] = [];

vi.mock('./source.ts', () => ({
  greyOf: (_: Source, page: number, width: number, pose: Pose) => {
    drawn.push(pose);
    const { turn = 0 } = pose;
    return Promise.resolve({ data: Uint8Array.of(turn === lying[page] ? 1 : 0, turn), w: width, h: width });
  },
}));

const clef = { x: 0.12, sign: 'G' };
/** How many clefs are found on the four staves of a page that stands, and of one on its head. */
let clefs = [4, 0];

/** Finds staves on a page that stands and on one on its head, clefs mostly on the first. */
class Reader extends EventTarget {
  postMessage({ id, grey, gutter: known }: { id: number; grey: Grey; gutter?: number }): void {
    asked.push([grey.w, known]);
    const [stands, turn = 0] = grey.data;
    const { systems, ...place } = pageOf([0.2, 0.6]);
    const many = clefs[stands === 1 ? 0 : 1];
    const found = systems.map((system, k) => ({
      ...system,
      clefs: k === 0 ? Array.from({ length: many ?? 0 }, () => clef) : [],
    }));
    const parted = gutter === undefined ? {} : { gutter };
    const data = { id, place: { ...place, ...parted, systems: stands === 1 || turn === 0 ? found : [] } };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
  }
  terminate(): void {
    // Nothing runs.
  }
}

const source: Source = {
  get count() {
    return lying.length;
  },
  ratio: () => Promise.resolve(1),
  draw: () => Promise.resolve(),
  words: (_, turn = 0) => Promise.resolve([{ text: `7${String(turn)}`, x: 0.1, y: 0.19 }]),
  names: () => Promise.resolve({ title: '', composer: '' }),
  close: () => undefined,
};

beforeEach(() => {
  drawn = [];
  asked = [];
  gutter = undefined;
  clefs = [4, 0];
  vi.stubGlobal('Worker', Reader);
});
afterEach(() => vi.unstubAllGlobals());

describe('reading pages', () => {
  it('turns one that lies on its side or its head until its staves show their clefs', async () => {
    lying = [0, 1, 3, 2];
    const pages = await readPages(source, [], () => Promise.resolve());
    expect(pages.map(({ turn }) => turn)).toEqual([undefined, 1, 3, 2]);
    expect(pages.every(({ systems }) => systems.length === 2)).toBe(true);
    // The words of the file are asked for with the page turned as it was read.
    expect(pages.map(({ numbers }) => numbers[0])).toEqual([[70], [71], [73], [72]]);
  });
  it('takes the way with the most clefs when a blurred page does not show them all', async () => {
    lying = [0, 1, 3, 2];
    clefs = [2, 1];
    const pages = await readPages(source, [], () => Promise.resolve());
    expect(pages.map(({ turn }) => turn)).toEqual([undefined, 1, 3, 2]);
    // One clef on four staves is as many as a page on its head may seem to have.
    clefs = [1, 0];
    const [page] = await readPages({ ...source, count: 1 }, [], () => Promise.resolve());
    lying = [2];
    const [low] = await readPages(source, [], () => Promise.resolve());
    expect([page?.turn, low?.turn]).toEqual([undefined, undefined]);
  });
  it('leaves a page as it is when no way to turn it shows more', async () => {
    lying = [9];
    const [page] = await readPages(source, [], () => Promise.resolve());
    expect([page?.turn, page?.systems.length, drawn.length]).toEqual([undefined, 2, 4]);
  });
  it('draws two pages on one picture twice as wide, and says where they were parted', async () => {
    lying = [0];
    gutter = 0.49;
    await readPages(source, [], () => Promise.resolve());
    expect(asked).toEqual([
      [1600, undefined],
      [3200, 0.49],
    ]);
  });
  it('goes on behind the pages it knows, and hands over all it has after each', async () => {
    lying = [0, 0, 0];
    const known = [pageOf([0.2, 0.6])];
    const seen: (readonly SheetPage[])[] = [];
    await readPages(source, known, (read) => Promise.resolve(void seen.push(read)));
    expect(seen.map((read) => read.length)).toEqual([2, 3]);
    expect([seen[1]?.[0], drawn.length]).toEqual([known[0], 2]);
  });
});
