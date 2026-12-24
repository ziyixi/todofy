import { el } from '@ziyixi/ui-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanRows } from '../clean.ts';
import { Outbox } from '../outbox.ts';
import { Reading } from '../reading.ts';
import { pageAt, printed, type Text } from '../text.ts';
import { LAKE, lakeText } from '../test/library.ts';
import { serve } from '../test/server.ts';
import { frame } from './frame.ts';
import type { Geometry } from './geometry.ts';
import { blockIn, letterOf, pageStart, spotIn, spotNear, type Leaf, type Spot } from './position.ts';
import { Reader } from './reader.ts';

/**
 * jsdom sets no text: on this screen a page takes so many letters, a chapter is one block, and the offset counts its
 * letters. The chapter that `lost` names cannot be loaded; the sheets are empty but for `rows`.
 */
const screen = vi.hoisted(() => ({ letters: 10, lost: -1, rows: [] as string[] }));

const flat: Geometry = {
  w: 400,
  h: 700,
  cols: 1,
  side: 20,
  top: 40,
  upright: false,
  columnW: 360,
  textH: 600,
  step: 400,
};
vi.mock('./geometry.ts', async (original) => ({ ...(await original<object>()), geometry: () => flat }));
vi.mock('./sheet.ts', () => ({
  sheetOf: (_: Text, chapter: number): Promise<Leaf> => {
    if (chapter === screen.lost) return Promise.reject(new TypeError('no network'));
    const [sheet, text, marks] = ['div', 'div', 'div'].map((name) => document.createElement(name));
    text?.append(cleanRows(screen.rows, lakeText));
    return Promise.resolve({ chapter, sheet, text, marks, pages: 1 } as Leaf);
  },
  lay: (leaf: Leaf) => {
    leaf.pages = Math.ceil((lakeText.chapters[leaf.chapter]?.n ?? 0) / screen.letters);
  },
}));
vi.mock('./position.ts', async (original) => ({
  ...(await original<object>()),
  spotOn: (book: Text, leaf: Leaf, page: number): Spot => {
    const { s = 0, b = 0, p = 0 } = book.chapters[leaf.chapter] ?? {};
    const offset = page * screen.letters;
    return { chapter: leaf.chapter, block: `b${String(b)}`, offset, page: p, letter: s + offset };
  },
  pageFor: (leaf: Leaf, { block, offset }: Spot) =>
    block === `b${String(lakeText.chapters[leaf.chapter]?.b)}` ? Math.floor(offset / screen.letters) : null,
}));

/** The place the phone read to: the fourth of ten letters each in the second chapter. */
const PLACE: Spot = { chapter: 1, block: 'b2', offset: 30, page: 9, letter: 70 };

let outbox: Outbox;
const reading = (text: Text = lakeText): Reader => new Reader(text, frame(), new Reading(LAKE, outbox));
const later = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const place = (): number | undefined => outbox.place(LAKE)?.letter;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 18) });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = (): void => undefined;
      disconnect = (): void => undefined;
    },
  );
  serve({});
  outbox = new Outbox();
  Object.assign(screen, { letters: 10, lost: -1, rows: [] });
});
afterEach(() => vi.useRealTimers());

describe("the reader's place", () => {
  it('is not moved by a screen whose page begins before it', async () => {
    screen.letters = 25;
    const reader = reading();
    await reader.open(PLACE);
    expect(reader.page).toBe(1);
    await later(2000);
    reader.close();
    expect(place()).toBe(70);
  });

  it('stays when the letters get another size, and goes with the next page', async () => {
    const reader = reading();
    await reader.open(PLACE);
    screen.letters = 20;
    reader.relay();
    await later(2000);
    expect(place()).toBe(70);
    reader.turn(1);
    await later(2000);
    expect(place()).toBe(80);
  });

  it('counts the letters of the whole page as read, not those after the place', async () => {
    screen.letters = 25;
    const reader = reading();
    await reader.open(PLACE);
    await later(2000);
    expect(reader.reading.spans).toEqual([[65, 90]]);
  });
});

describe('a book converted again', () => {
  const one = { ...lakeText, chapters: [{ f: 'c/0.json', t: 'All', p: 1, p1: 12, n: 40, s: 0, b: 0 }] } as Text;

  it('is opened at the letter when the chapter of a note is no more', async () => {
    const reader = reading(one);
    await reader.open({ ...PLACE, chapter: 0, block: 'b0', offset: 0, letter: 0 });
    await reader.goTo({ ...PLACE, letter: 30 });
    expect([reader.leaf?.chapter, reader.page]).toEqual([0, 3]);
  });
});

describe('a chapter that does not load', () => {
  it('puts the page back that a finger pulled aside', async () => {
    const reader = reading();
    await reader.open({ ...PLACE, chapter: 0, block: 'b0', letter: 30 });
    const at = reader.leaf?.sheet.style.transform;
    screen.lost = 1;
    reader.pull(-200);
    expect(reader.leaf?.sheet.style.transform).not.toBe(at);
    reader.turn(1);
    await later(0);
    expect(reader.leaf?.sheet.style.transform).toBe(at);
    expect(reader.spot?.letter).toBe(30);
  });

  it('leaves the reader where they are when the line leads there', async () => {
    const reader = reading();
    await reader.open(PLACE);
    screen.lost = 0;
    await reader.goLetter(5);
    expect([reader.leaf?.chapter, reader.page]).toEqual([1, 3]);
    await later(2000);
    expect(place()).toBe(70);
  });
});

describe('two jumps in a row', () => {
  it('end where the last one leads, whichever chapter comes first', async () => {
    const reader = reading();
    await reader.open(PLACE);
    const first = reader.goLetter(5);
    await reader.goLetter(65);
    await first;
    expect([reader.leaf?.chapter, reader.page]).toEqual([1, 2]);
    await Promise.all([reader.goLetter(65), reader.goLetter(25)]);
    expect([reader.leaf?.chapter, reader.page]).toEqual([0, 2]);
  });
});

describe('a page of the file', () => {
  // The first paragraph crosses into page 8, the code into page 9; the note was gathered from page 10.
  const rows = [
    '<p id="b2" data-p="7">01234<a class="pg" data-p="8"></a>56789</p>',
    '<pre id="b3" data-p="8">01234567<a class="pg" data-p="9"></a>89</pre>',
    '<ul id="b4" data-p="11"><li id="b5" data-p="11">0123456789</li><li id="b6" data-p="12">0123456789</li></ul>',
  ];
  const note = el('section', { class: 'notes' }, el('p', { id: 'b9', 'data-p': '10' }, '0123456789'));
  const text = el('div', {}, cleanRows(rows, lakeText), note);
  const leaf = { chapter: 1, text } as unknown as Leaf;

  it('begins at its first block or inside the one that crosses into it', () => {
    const start = (page: number): unknown => {
      const spot = pageStart(lakeText, leaf, page);
      return spot && [spot.block, spot.offset, spot.page];
    };
    expect([1, 7, 8, 9, 12].map(start)).toEqual([
      ['b2', 0, 7],
      ['b2', 0, 7],
      ['b2', 5, 8],
      ['b3', 8, 9],
      ['b6', 0, 12],
    ]);
    // Nothing stands on page 10 but a note: the next page is where the text goes on.
    expect(start(10)).toEqual(['b4', 0, 11]);
    expect(start(13)).toBeNull();
  });

  it('is said of a place inside a block', () => {
    const block = blockIn(text, 'b3') ?? expect.unreachable();
    // Fifty letters on the sheet stand for the chapter's sixty.
    expect(spotIn(lakeText, leaf, block, 9)).toEqual({ chapter: 1, block: 'b3', offset: 9, page: 9, letter: 63 });
  });

  it('opens where it begins, and says so', async () => {
    const reader = reading();
    await reader.open(PLACE);
    // The sheets of these tests are empty: a page nobody finds is the last of its chapter.
    await reader.goPage(3);
    expect([reader.leaf?.chapter, reader.page]).toEqual([0, 3]);
    expect(reader.frame.way.hidden).toBe(false);
    reader.frame.way.click();
    await later(0);
    expect([reader.leaf?.chapter, reader.page]).toEqual([1, 3]);
    expect(reader.frame.quick.jump.textContent).toBe('第 7 / 10 页');
  });
});

describe('a place on the line of the whole book', () => {
  const [five, ten, twenty] = [5, 10, 20].map((letters) => 'x'.repeat(letters));
  const mark = (page: number): string => `<a class="pg" data-p="${String(page)}"></a>`;

  it('opens on the page that was said under the finger', async () => {
    // Sixty letters from page 7 on: page 8 begins at the fifth, page 9 at the tenth, page 10 at the fortieth.
    screen.rows = [`<p id="b2" data-p="7">${five}${mark(8)}${five}${mark(9)}${ten}${twenty}${mark(10)}${twenty}</p>`];
    const reader = reading();
    await reader.open(PLACE);
    const at = async (letter: number): Promise<unknown> => {
      await reader.goLetter(letter);
      return [printed(lakeText, pageAt(lakeText, letter)), reader.frame.quick.jump.textContent, reader.spot?.offset];
    };
    expect(await at(62)).toEqual([7, '第 7 / 10 页', 22]);
    // Reckoned from the ends of the chapter this is page 10, which begins ten letters on.
    expect(await at(70)).toEqual([8, '第 8 / 10 页', 40]);
  });

  it('is found in the item of a list', () => {
    const rows = [
      '<p id="b2">0123456789</p>',
      '<ul id="b3"><li id="b4">0123456789</li><li id="b5">0123456789</li></ul>',
    ];
    const leaf = { chapter: 1, text: el('div', {}, cleanRows(rows, lakeText)) } as unknown as Leaf;
    const near = (letter: number): unknown => {
      const spot = spotNear(lakeText, leaf, letter);
      return spot && [spot.block, spot.offset, spot.letter];
    };
    // Thirty letters on the sheet stand for the chapter's sixty.
    expect([40, 50, 64, 92, 100].map(near)).toEqual([
      ['b2', 0, 40],
      ['b2', 5, 50],
      ['b4', 2, 64],
      ['b5', 6, 92],
      ['b5', 9, 98],
    ]);
    // A chapter of pictures has no letters to count.
    const pictures = el('div', {}, cleanRows(['<figure id="b2" data-p="7"></figure>'], lakeText));
    expect(spotNear(lakeText, { ...leaf, text: pictures }, 50)).toBeNull();
  });
});

describe('the letter of a mark', () => {
  it('counts the items of a list before its own', () => {
    const ten = (name: 'p' | 'li', id: string): HTMLElement => el(name, { id }, '0123456789');
    const text = el(
      'div',
      {},
      ten('p', 'b2'),
      el('ul', { id: 'b3' }, ten('li', 'b4'), ten('li', 'b5')),
      ten('p', 'b6'),
    );
    const at = (id: string): number =>
      letterOf(lakeText, { chapter: 1, text }, text.querySelector(`#${id}`) ?? expect.unreachable(), 5);
    // Forty letters on the sheet stand for the chapter's sixty.
    expect(['b2', 'b4', 'b5', 'b6'].map(at)).toEqual([48, 63, 78, 93]);
  });
});
