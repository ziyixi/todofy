import { describe, expect, it } from 'vitest';
import type { SystemPlace } from './analyse.ts';
import { headsBefore } from './before.ts';
import type { Clef } from './heads.ts';

type Sign = Clef['sign'];

/** A system by the clefs of each staff: the one at its head, then others with where they stand; and its key. */
function system(staves: readonly (readonly [Sign, ...(readonly [number, Sign])[]])[], key = 0): SystemPlace {
  return {
    left: 0.1,
    right: 0.9,
    head: 0.2,
    cuts: [],
    box: { left: 0.08, top: 0.1, right: 0.92, bottom: 0.3 },
    strange: [],
    staves: staves.map((_, staff) => ({ y: 0.1 + staff * 0.1, gap: 0.01 })),
    clefs: staves.flatMap(([first, ...others], staff): Clef[] => [
      { staff, x: 0.11, sign: first },
      ...others.map(([x, sign]) => ({ staff, x, sign })),
    ]),
    key,
  };
}

/** What stands before each staff: which system's which staff, and a mark where it is not sure. */
const before = (places: readonly SystemPlace[], at: number, x: number): string =>
  headsBefore(places, at, x)
    .map(({ system: from, staff, sure }) => `${String(from)}.${String(staff)}${sure ? '' : '?'}`)
    .join(' ');

const plain = (key = 0): SystemPlace => system([['G'], ['F']], key);

describe('the clef before a row', () => {
  it('is the one at the head of its own staff while that holds', () => {
    const changed = system([['G'], ['F', [0.5, 'G'], [0.7, 'F']]]);
    expect(before([plain(), plain()], 0, 0.5)).toBe('0.0 0.1');
    expect(before([changed, plain()], 0, 0.4)).toBe('0.0 0.1');
    // Changed back again.
    expect(before([changed, plain()], 0, 0.8)).toBe('0.0 0.1');
  });

  it('is that of another staff of the system once it has changed', () => {
    const low = system([['G'], ['F', [0.5, 'G'], [0.88, 'F']]]);
    expect(before([low, plain()], 0, 0.6)).toBe('0.0 0.0');
  });

  it('is that of the nearest system with such a clef and the same key', () => {
    const high = system([['G', [0.5, 'F'], [0.88, 'G']], ['G']], 2);
    const next = system([['G'], ['G']], 2);
    expect(before([plain(2), plain(2), high, next], 2, 0.6)).toBe('1.1 2.1');
    expect(before([plain(2), plain(-1), high, next], 2, 0.6)).toBe('0.1 2.1');
    expect(before([plain(2), plain(-1), high, next, plain(2)], 2, 0.6)).toBe('0.1 2.1');
    expect(before([plain(-1), high, next, plain(2)], 1, 0.6)).toBe('3.1 1.1');
  });

  it('is its own, but not sure, when no staff begins with such a clef in the same key', () => {
    const high = system([['G', [0.5, 'F'], [0.88, 'G']], ['G']], 2);
    expect(before([plain(3), high], 1, 0.6)).toBe('1.0? 1.1');
  });
});

describe('it is not sure which clef holds', () => {
  it('behind a place where one may have changed, until the next that is known', () => {
    const torn = system([['G'], ['F', [0.4, null], [0.6, 'G'], [0.88, 'F']]]);
    expect(before([torn, plain()], 0, 0.5)).toBe('0.0 0.1?');
    expect(before([torn, plain()], 0, 0.7)).toBe('0.0 0.0');
  });

  it('when the next system begins with another one: a change was missed', () => {
    const next = system([['G'], ['G']]);
    expect(before([plain(), next], 0, 0.5)).toBe('0.0 0.1?');
    // One that was found stands before the one that was missed.
    const changed = system([['G'], ['F', [0.5, 'G']]]);
    expect(before([changed, plain()], 0, 0.4)).toBe('0.0 0.1');
    expect(before([changed, plain()], 0, 0.6)).toBe('0.0 0.1?');
    // A system with more staves says nothing about this one's.
    expect(before([plain(), system([['G'], ['G'], ['F']])], 0, 0.5)).toBe('0.0 0.1');
  });

  it('where the head could not be read, and on pages read before clefs were looked for', () => {
    expect(before([system([['G'], [null]])], 0, 0.5)).toBe('0.0 0.1?');
    const { clefs: _clefs, key: _key, ...old } = plain();
    expect(before([old, old], 0, 0.5)).toBe('0.0? 0.1?');
  });
});

describe('the key before a row', () => {
  it('is not sure in a system before one with another key', () => {
    expect(before([plain(1), plain(1), plain(-2), plain(-2)], 1, 0.5)).toBe('1.0? 1.1?');
    expect(before([plain(1), plain(1), plain(-2), plain(-2)], 0, 0.5)).toBe('0.0 0.1');
    expect(before([plain(4), plain(4), plain(-4), plain(4)], 1, 0.5)).toBe('1.0? 1.1?');
  });

  it('is not sure where one system alone seems to have another, but before it: some signs were not seen', () => {
    const places = [plain(4), plain(4), plain(0), plain(4), plain(3), plain(4)];
    const sure = places.map((_, at) => headsBefore(places, at, 0.5).every((copied) => copied.sure));
    expect(sure).toEqual([true, true, false, true, false, true]);
  });
});

it('what the next piece begins with says nothing about the end of this one', () => {
  const next = system([['G'], ['G']], -3);
  const sure = (end?: number): boolean[] =>
    headsBefore([plain(), next, next], 0, 0.5, end).map((copied) => copied.sure);
  expect([sure(), sure(1)]).toEqual([
    [false, false],
    [true, true],
  ]);
});

it('nothing is copied for a system that is not there', () => {
  expect(headsBefore([], 0, 0.5)).toEqual([]);
});
