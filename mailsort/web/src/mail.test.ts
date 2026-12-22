/** mail.ts: hours added up into the days and weeks of the browser's zone (Asia/Shanghai here), paths and addresses. */
import { MailPlace } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { ClassificationProvider } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import {
  between,
  hoursOf,
  lastDays,
  midnight,
  pathsOf,
  perDay,
  perDayAndHour,
  perHour,
  readSelection,
  selectionQuery,
  spanOf,
  total,
  type Selection,
} from './mail.ts';
import { COUNTED_FROM, mailSeries, NOW } from './test/fakeServer.ts';

const HOUR = 3_600_000;
const days = lastDays(NOW, 28);
const hours = hoursOf(timestampFromMs(COUNTED_FROM), [
  mailSeries('p1', MailPlace.INBOX, { 1: 2 }),
  // 16 hours ago is local midnight, still the day before in UTC.
  mailSeries('p2', MailPlace.ARCHIVED, { 16: 3, 17: 4 }, ClassificationProvider.CODEX),
  mailSeries('newsletter', MailPlace.SPAM, { 200: 5 }, ClassificationProvider.UNSPECIFIED),
]);

describe('days', () => {
  it('begin at local midnight, so mail of the early morning is of today', () => {
    expect(new Date(midnight(NOW)).toISOString()).toBe('2026-09-30T16:00:00.000Z');
    expect(days).toHaveLength(28);
    expect(total(between(hours, midnight(NOW), Infinity))).toBe(5);
    const series = perDay(hours, days);
    expect(series.map(({ name, values }) => [name, values.at(-1), values.at(-2)])).toEqual([
      ['P1 及时看', 2, 0],
      ['P2 两三天内看', 3, 4],
      // A retired label is no tier.
      ['没有分级', 0, 0],
    ]);
    expect(series[2]?.colour).toBe('neutral');
  });

  it('count each hour of the day, and say nothing of an hour still to come', () => {
    const today = perDayAndHour(hours, lastDays(NOW, 1), NOW)[0] ?? [];
    expect([today[0], today[1], today[15], today[16], today[17]]).toEqual([3, 0, 2, 0, null]);
    expect(perHour(hours).reduce((sum, n) => sum + n, 0)).toBe(14);
  });
});

describe('pathsOf', () => {
  it('leads every mail from its arrival over who decided it and its tier to its place', () => {
    const { stops, links, total: all } = pathsOf(hours, 2);
    expect(all).toBe(16);
    expect(stops.map(({ name, column }) => [name, column])).toEqual([
      ['到信', 0],
      ['Claude 判断', 1],
      ['Codex 判断', 1],
      ['没判断成', 1],
      ['等下一批', 1],
      ['P1 及时看', 2],
      ['P2 两三天内看', 2],
      ['没有分级', 2],
      ['留在收件箱', 3],
      ['归档', 3],
      ['留在垃圾箱', 3],
    ]);
    const into = (id: string) => links.filter(({ to }) => to === id).reduce((sum, { value }) => sum + value, 0);
    const from = (id: string) => links.filter((link) => link.from === id).reduce((sum, { value }) => sum + value, 0);
    expect(from('in')).toBe(16);
    expect(into('waiting')).toBe(2);
    for (const id of ['tier-p1', 'tier-p2', 'tier-']) expect(into(id)).toBe(from(id));
    expect(links).toContainEqual({ from: 'tier-p2', to: 'archived', value: 7, colour: 2 });
  });

  it('draws nothing without mail', () => {
    expect(pathsOf([], 0)).toEqual({ stops: [], links: [], total: 0 });
  });
});

describe('a selection', () => {
  const today = midnight(NOW);

  it.each<[Selection, string]>([
    [{ tier: 'p2', day: today, hour: 9 }, '?tier=p2&day=2026-10-01&hour=9'],
    [{ tier: '', place: 'inbox', week: true }, '?tier=none&place=inbox&days=7'],
    [{ sender: '0123456789abcdef' }, '?sender=0123456789abcdef'],
    [{ day: days[0] ?? 0, hour: 0 }, '?day=2026-09-04&hour=0'],
  ])('is read back from its address: %o', (selection, query) => {
    expect(selectionQuery(selection)).toBe(query);
    expect(readSelection(query, days)).toEqual(selection);
  });

  it('leaves out what is not valid, and is none when nothing is left', () => {
    expect(readSelection('?tier=p9&place=attic&sender=me@example.com&day=2020-01-01&hour=9', days)).toBeNull();
    expect(readSelection('?day=2026-10-01&hour=24', days)).toEqual({ day: today });
    expect(readSelection('', days)).toBeNull();
    expect(selectionQuery({})).toBe('');
  });

  it('spans its hour, its day, its week or every day counted', () => {
    expect(spanOf({ day: today, hour: 9 }, days, NOW)).toEqual([today + 9 * HOUR, today + 10 * HOUR]);
    expect(spanOf({ day: today }, days, NOW)).toEqual([today, today + 24 * HOUR]);
    expect(spanOf({ week: true }, days, NOW)).toEqual([midnight(NOW, 6), NOW + 1]);
    expect(spanOf({ tier: 'p1' }, days, NOW)).toEqual([days[0], NOW + 1]);
  });
});
