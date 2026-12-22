/**
 * The columns of 查找's chart from a search's summary: by the hour, day, week or month as the time grows, over the
 * searched days or from the oldest result to today, each naming the days a click narrows to; and the results by day.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { SearchResultSchema, SearchSummarySchema, type SearchSummary } from '@ziyixi/proto/recall/ui/v1/page_pb';
import { byDay, foundTimes, shownUrl } from './found.ts';
import { at, NOW } from './test/fakeServer.ts';

const ANY = { after: '', before: '' };

function summary(...sites: readonly (readonly string[])[]): SearchSummary {
  return create(SearchSummarySchema, {
    resultCount: sites.flat().length,
    sites: sites.map((times, index) => ({
      site: `s${String(index)}.example`,
      resultCount: times.length,
      lastVisitTimes: times.map((time) => timestampFromMs(at(time))),
    })),
  });
}

describe('foundTimes', () => {
  it('has a column a day from the oldest result to today, one count per site', () => {
    const times = foundTimes(summary(['2026-10-09 09:00', '2026-10-07 23:59'], ['2026-10-07 00:00']), ANY, NOW);
    expect(times?.unit).toBe('day');
    expect(times?.bins.map(({ after, before }) => [after, before])).toEqual([
      ['2026-10-07', '2026-10-08'],
      ['2026-10-08', '2026-10-09'],
      ['2026-10-09', '2026-10-10'],
    ]);
    expect(times?.counts).toEqual([
      [1, 0, 1],
      [1, 0, 0],
    ]);
  });

  it('covers the searched days even where nothing was found; a visit past their end counts in the last', () => {
    const searched = { after: '2026-10-01', before: '2026-10-05' };
    const times = foundTimes(summary(['2026-10-05 00:20', '2026-10-03 12:00']), searched, NOW);
    expect(times?.bins).toHaveLength(4);
    expect(times?.counts).toEqual([[0, 0, 1, 1]]);
  });

  it('has the hours of a single day, which narrow nothing further', () => {
    const times = foundTimes(summary(['2026-10-08 13:30']), { after: '2026-10-08', before: '2026-10-09' }, NOW);
    expect(times?.unit).toBe('hour');
    expect(times?.bins).toHaveLength(24);
    expect(times?.bins[13]).toEqual({ from: at('2026-10-08 13:00'), to: at('2026-10-08 14:00') });
    expect(times?.counts[0]?.[13]).toBe(1);
  });

  it('puts days together into whole weeks up to today, then into months', () => {
    const weeks = foundTimes(summary(['2026-08-01 10:00']), ANY, NOW);
    expect(weeks?.unit).toBe('week');
    expect(weeks?.bins.at(-1)).toMatchObject({ after: '2026-10-03', before: '2026-10-10' });
    expect(weeks?.bins[0]?.after).toBe('2026-08-01');
    const months = foundTimes(summary(['2025-11-20 10:00', '2026-10-01 10:00']), ANY, NOW);
    expect(months?.unit).toBe('month');
    expect(months?.bins[0]).toMatchObject({ after: '2025-11-20', before: '2025-12-01' });
    expect(months?.bins).toHaveLength(12);
    expect(months?.counts[0]?.at(-1)).toBe(1);
  });

  it('is null without a time to draw', () => {
    expect(foundTimes(summary([]), ANY, NOW)).toBeNull();
  });
});

describe('the list', () => {
  it('keeps the order and puts the results of one day together', () => {
    const result = (title: string, time?: string) =>
      create(SearchResultSchema, {
        title,
        ...(time === undefined ? {} : { lastVisitTime: timestampFromMs(at(time)) }),
      });
    const days = byDay([result('a', '2026-10-09 09:00'), result('b', '2026-10-09 08:00'), result('c')]);
    expect(days.map(([day, own]) => [day, own.map(({ title }) => title)])).toEqual([
      ['2026-10-09', ['a', 'b']],
      ['', ['c']],
    ]);
  });

  it('reads an address without its scheme and escapes, and leaves a broken one as it is', () => {
    expect(shownUrl('https://www.example.com/%E7%B4%A2%E5%BC%95/')).toBe('example.com/索引');
    expect(shownUrl('http://example.com/%E7%B4')).toBe('example.com/%E7%B4');
  });
});
