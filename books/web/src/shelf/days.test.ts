import { afterEach, expect, it, vi } from 'vitest';
import { serve } from '../test/server.ts';
import { daysChart } from './days.ts';
import { lastDays, Library } from './library.ts';

afterEach(() => vi.useRealTimers());

// The tests' zone is that of Los Angeles (../test/setup.ts): its clock goes forward on 14 March 2027, and back on
// 7 November.
it.each([
  ['half an hour after midnight, with a day of 23 hours before it', '2027-03-20T07:30:00Z', '2027-02-19', '2027-03-20'],
  [
    'half an hour before midnight, with a day of 25 hours before it',
    '2027-11-21T07:30:00Z',
    '2027-10-22',
    '2027-11-20',
  ],
])('has each of the last 30 days once: %s', (_, at, first, last) => {
  const days = lastDays(new Date(at).getTime());
  expect(new Set(days).size).toBe(30);
  expect([days[0], days.at(-1)]).toEqual([first, last]);
});

it('asks for the days it draws, and draws what was read on the day the clock went forward', async () => {
  vi.useFakeTimers({ now: new Date('2027-03-20T07:30:00Z') });
  const day = { book: 'books/invented-book-a', day: '2027-03-14', read_seconds: 3600, letter_count: 9000 };
  const asked = serve({
    'GET /api/v1/shelf:queryReadingDays?start_day=2027-02-19&end_day=2027-03-20': { reading_days: [day] },
  });
  const library = new Library();
  await library.loadDays();
  expect(asked).toHaveLength(1);
  expect(daysChart(library, Date.now()).textContent).toContain('60');
});
