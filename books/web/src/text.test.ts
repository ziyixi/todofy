import { describe, expect, it } from 'vitest';
import { lakeText } from './test/library.ts';
import {
  chapterAt,
  chapterOfBlock,
  chapterOfPage,
  covered,
  find,
  mergeSpans,
  pageAt,
  pageWords,
  percent,
  printed,
  type Text,
  type Words,
} from './text.ts';

describe('places in a book', () => {
  it('knows the chapter of a letter and of a block', () => {
    expect([0, 39, 40, 99].map((letter) => chapterAt(lakeText, letter))).toEqual([0, 0, 1, 1]);
    expect(['b0', 'b1', 'b2', 'b9'].map((block) => chapterOfBlock(lakeText, block))).toEqual([0, 0, 1, 1]);
  });

  it('counts pages as they are printed, from the first numbered one', () => {
    expect([1, 2, 3, 12].map((page) => printed(lakeText, page))).toEqual([null, null, 1, 10]);
  });

  it('says where a page is among the printed ones', () => {
    expect([0, 2, 3, 12].map((page) => pageWords(lakeText, page))).toEqual([
      '去第几页',
      '正文前第 2 页',
      '第 1 / 10 页',
      '第 10 / 10 页',
    ]);
    expect(pageWords({ offset: 40, pages: 12 }, 7)).toBe('第 7 / 12 张');
  });

  it('knows the chapter that has a page, and about where in it a letter is printed', () => {
    expect([1, 6, 7, 12, 99].map((page) => chapterOfPage(lakeText, page))).toEqual([0, 0, 1, 1, 1]);
    expect([0, 20, 40, 70, 100].map((letter) => pageAt(lakeText, letter))).toEqual([1, 4, 7, 10, 12]);
    // A heading says its page: half of the letters after it are on its last pages.
    const toc = [...lakeText.toc, [2, 'Reeds', 1, 'b5', 11, 60]];
    expect([59, 60, 80].map((letter) => pageAt({ ...lakeText, toc } as Text, letter))).toEqual([11, 11, 12]);
  });

  it('never says a book is read before its end', () => {
    expect([0, 0.004, 0.5, 0.999, 1].map(percent)).toEqual(['0%', '不到 1%', '50%', '99%', '99%']);
  });
});

describe('what was read', () => {
  it('joins stretches that touch or nearly do', () => {
    expect(
      mergeSpans([
        [50, 60],
        [0, 10],
        [8, 20],
      ]),
    ).toEqual([
      [0, 20],
      [50, 60],
    ]);
    expect(
      mergeSpans(
        [
          [0, 10],
          [15, 20],
        ],
        5,
      ),
    ).toEqual([[0, 20]]);
  });

  it('says how much of a chapter they cover', () => {
    const spans = mergeSpans([
      [0, 10],
      [30, 100],
    ]);
    expect(covered(spans, 0, 40)).toBe(0.5);
    expect(covered(spans, 40, 100)).toBe(1);
  });
});

describe('the search in a book', () => {
  const rows: readonly Words[] = [
    [0, 'b0', 1, 'The water was still.'],
    [0, 'b1', 2, 'Still, nobody went near the Water.'],
    [1, 'b2', 7, '湖水很静。'],
  ];

  it('finds a phrase, and counts its place in letters of the whole book', () => {
    expect(find(rows, ' nobody went ')).toEqual([
      {
        chapter: 0,
        block: 'b1',
        page: 2,
        letter: 27,
        before: 'Still, ',
        match: 'nobody went',
        after: ' near the Water.',
      },
    ]);
    expect(find(rows, '很静').map(({ block, letter }) => [block, letter])).toEqual([['b2', 56]]);
  });

  it('looks for each word when no block holds the phrase', () => {
    expect(find(rows, 'water still').map(({ block }) => block)).toEqual(['b0', 'b1']);
    expect(find(rows, 'water fire')).toEqual([]);
    expect(find(rows, '  ')).toEqual([]);
  });
});
