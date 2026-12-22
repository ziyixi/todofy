import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { localDays } from '../src/local-days.ts';

const now = Date.parse('2026-11-03T20:00:00Z');

/** The beginning SQLite gives the day of each moment. */
function starts(sql: string, moments: readonly string[]): string[] {
  const database = new DatabaseSync(':memory:');
  const read = database.prepare(`SELECT ${sql} AS time FROM (SELECT CAST(? AS INTEGER) AS started_ms)`);
  const found = moments.map((moment) => new Date(Number(read.get(Date.parse(moment))?.['time'])).toISOString());
  database.close();
  return found;
}

test('days begin at midnight where the reader is, over a clock change too', () => {
  const days = localDays('America/Los_Angeles', 4, now);
  expect(new Date(days.from).toISOString()).toBe('2026-10-31T07:00:00.000Z');
  // The first of November has 25 hours there: its last ones are counted from an hour after midnight, still that day.
  expect(
    starts(days.start, [
      '2026-11-01T06:59:59Z',
      '2026-11-01T07:00:00Z',
      '2026-11-02T07:59:59Z',
      '2026-11-02T08:00:00Z',
      '2026-11-03T20:00:00Z',
    ]),
  ).toEqual([
    '2026-10-31T07:00:00.000Z',
    '2026-11-01T07:00:00.000Z',
    '2026-11-01T08:00:00.000Z',
    '2026-11-02T08:00:00.000Z',
    '2026-11-03T08:00:00.000Z',
  ]);
});

test('without a time zone the days are those of UTC, and east of it they begin the day before', () => {
  const plain = localDays('', 2, now);
  expect(new Date(plain.from).toISOString()).toBe('2026-11-02T00:00:00.000Z');
  expect(starts(plain.start, ['2026-11-02T23:59:59Z'])).toEqual(['2026-11-02T00:00:00.000Z']);
  const east = localDays('Asia/Kolkata', 1, now);
  expect(new Date(east.from).toISOString()).toBe('2026-11-03T18:30:00.000Z');
  expect(starts(east.start, ['2026-11-03T18:29:59Z', '2026-11-03T18:30:00Z'])).toEqual([
    '2026-11-02T18:30:00.000Z',
    '2026-11-03T18:30:00.000Z',
  ]);
});

test('refuses a time zone it does not know', () => {
  expect(() => localDays('Synthetic/Nowhere', 7, now)).toThrow('Name a known IANA time zone.');
});
