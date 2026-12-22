/** What a handler asks of a request (src/request.ts). */
import { describe, expect, it } from 'vitest';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { dayStart, namedFields, namedIds } from '../src/request.ts';

function refusal(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (error instanceof RpcError) return error.reason;
    throw error;
  }
  return 'none';
}

describe('a request', () => {
  it('names its resource as the pattern does', () => {
    const ids = (name: string) => namedIds(name, 'shelves/*/books/*', /^[a-z]+$/);
    expect(ids('shelves/one/books/two')).toEqual(['one', 'two']);
    expect(namedIds('shelf', 'shelf', /^x$/)).toEqual([]);
    for (const name of ['', 'shelves/one', 'shelves/one/books/2', 'desks/one/books/two', 'shelves/one/books/two/x'])
      expect(
        refusal(() => ids(name)),
        name,
      ).toBe('NOT_FOUND');
  });

  it('names fields that may change, or none for all of them', () => {
    const known = ['title', 'author'] as const;
    expect([...namedFields(undefined, known)]).toEqual(['title', 'author']);
    expect([...namedFields({ paths: ['author', 'author'] }, known)]).toEqual(['author']);
    expect(refusal(() => namedFields({ paths: ['title', 'state'] }, known))).toBe('BAD_REQUEST');
    expect(refusal(() => namedFields({ paths: ['*', 'title'] }, known))).toBe('BAD_REQUEST');
  });

  it('names a day that is in the calendar', () => {
    expect(dayStart('2028-02-29')).toBe(Date.UTC(2028, 1, 29));
    for (const day of ['2026-02-29', '2026-2-9', '2026-13-01', '', '2026-01-01T00:00:00Z'])
      expect(
        refusal(() => dayStart(day)),
        day,
      ).toBe('BAD_REQUEST');
  });
});
