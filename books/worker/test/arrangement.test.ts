import { describe, expect, it } from 'vitest';
import { arranged, rearranged, type Item } from '../src/arrangement.ts';

const folder = (id: string, ...books: string[]): Item => ({ id, title: id, books });

describe('the order of the shelf', () => {
  it('holds every book once, the ones it does not name first', () => {
    const kept = ['a', folder('f', 'b', 'gone'), 'a', folder('g', 'b')];
    expect(arranged(kept, ['new', 'a', 'b'])).toEqual(['new', 'a', folder('f', 'b')]);
  });

  it('keeps the place of a deleted book while the owner moves the others', () => {
    const kept = ['a', 'x', 'b', folder('f', 'c', 'y')];
    const hidden = new Set(['x', 'y']);
    expect(rearranged(['b', folder('f', 'c'), 'a'], kept, hidden)).toEqual(['b', folder('f', 'c', 'y'), 'a', 'x']);
    expect(rearranged(['b', 'c', 'a'], kept, hidden)).toEqual(['b', 'c', 'a', 'x']);
    expect(rearranged(['a'], ['x', 'a'], hidden)).toEqual(['x', 'a']);
  });
});
