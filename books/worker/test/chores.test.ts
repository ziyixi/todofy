import { describe, expect, it } from 'vitest';
import { passagesOf } from '../src/chores.ts';

describe('the paragraphs of a conversion', () => {
  it('know the letters before them on the scale of the book', () => {
    const rows = [[0, 'b1', 1, 'aaaa'], [0, 'b2', 2, 'bbbbbb'], 'no row', [0, 'b3', 'page', 'x'], [1, 'b4', 3, 'cc']];
    expect(passagesOf(rows, 24).map(({ block, letter }) => [block, letter])).toEqual([
      ['b1', 0],
      ['b2', 8],
      ['b4', 20],
    ]);
  });
});
