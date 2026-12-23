import { describe, expect, it } from 'vitest';
import { pieceOf } from '../test/pieces.ts';
import { blocksOf, dayWords, lastDays, minutes, minuteWords, practiceIn, seriesOf } from './practice.ts';
import { shortDay, streak, totals } from './practice.ts';

const now = Date.parse('2026-12-22T20:00:00Z');
const with_ = (id: string, days: Record<string, number>) => pieceOf(id, { mine: { bars: [], days } });

describe('lastDays', () => {
  it('counts days on the calendar, also over a change of the clock', () => {
    expect(lastDays(3, now)).toEqual(['2026-12-20', '2026-12-21', '2026-12-22']);
    const spring = lastDays(4, Date.parse('2026-03-09T07:30:00Z'));
    expect(spring).toEqual(['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09']);
  });
});

describe('the days of all pieces', () => {
  const pieces = [
    with_('waltz-001', { '2026-12-21': 120, '2026-11-01': 9000 }),
    with_('nocturne-1', { '2026-12-22': 600, '2026-12-21': 300 }),
    with_('unplayed-1', {}),
  ];

  it('begin with the piece practised most, and leave out what was not played', () => {
    const practice = practiceIn(pieces, 3, now);
    expect(practice.pieces.map(({ title }) => title)).toEqual(['Piece nocturne-1', 'Piece waltz-001']);
    expect(totals(practice)).toEqual([0, 420, 600]);
    expect(seriesOf(practice)).toEqual([
      { name: 'Piece nocturne-1', values: [0, 5, 10] },
      { name: 'Piece waltz-001', values: [0, 2, 0] },
    ]);
  });

  it('come to the same in the chart as in the number of the day, and leave out what was only looked at', () => {
    const seconds = [240, 35, 35, 35, 35, 35, 5, 5];
    const some = seconds.map((each, k) => with_(`piece-00${String(k)}`, { '2026-12-22': each }));
    const practice = practiceIn(some, 1, now);
    const column = seriesOf(practice).reduce((sum, { values }) => sum + (values[0] ?? 0), 0);
    expect(totals(practice)).toEqual([415]);
    expect(minuteWords(column)).toBe(`${String(minutes(415))} 分钟`);
    expect(minuteWords(column)).toBe('7 分钟');
    expect([0, 0.5, 10].map(minuteWords)).toEqual(['0 分钟', '1 分钟', '10 分钟']);
  });

  it('put the rest together when there are many, and still draw when there is none', () => {
    const many = Array.from({ length: 8 }, (_, k) => with_(`piece-00${String(k)}`, { '2026-12-22': 600 - k * 60 }));
    const series = seriesOf(practiceIn(many, 2, now));
    expect(series).toHaveLength(6);
    expect(series.at(-1)).toMatchObject({ name: '其他 3 首', values: [0, 12] });
    expect(seriesOf(practiceIn([], 2, now))).toEqual([{ name: '练琴', values: [0, 0] }]);
  });
});

describe('streak', () => {
  const back = (days: number): string => lastDays(days + 1, now)[0] ?? '';
  const played = (...days: number[]) => with_('waltz-001', Object.fromEntries(days.map((day) => [back(day), 60])));

  it('counts days in a row, and does not break them before today is over', () => {
    expect(streak([played(0, 1, 2, 4)], now)).toBe(3);
    expect(streak([played(1, 2, 4)], now)).toBe(2);
    expect(streak([played(2, 3)], now)).toBe(0);
    expect(streak([], now)).toBe(0);
  });

  it('is not kept up by a look at a piece', () => {
    const glance = with_('nocturne-1', { [back(1)]: 5 });
    expect(streak([played(0, 2), glance], now)).toBe(1);
  });

  it('goes on beyond the five weeks of the chart, over all pieces together', () => {
    const [even, odd] = [0, 1].map((half) => played(...Array.from({ length: 45 }, (_, k) => 2 * k + half)));
    expect(
      streak(
        [even, odd].filter((piece) => piece !== undefined),
        now,
      ),
    ).toBe(90);
  });
});

describe('blocksOf', () => {
  it('shows each bar of a short piece, also one that was not reached', () => {
    expect(blocksOf([30, 0, 60], 4)).toEqual([30, 0, 60, 0]);
    expect(blocksOf([], 0)).toEqual([]);
  });

  it('joins the bars of a long one, with the seconds each of them got', () => {
    const blocks = blocksOf(
      Array.from({ length: 325 }, (_, k) => (k < 6 ? 30 : k === 324 ? 12 : 0)),
      325,
    );
    expect(blocks).toHaveLength(55);
    expect([blocks[0], blocks[1], blocks.at(-1)]).toEqual([30, 0, 12]);
  });
});

it('says days and minutes in words', () => {
  expect([minutes(0), minutes(5), minutes(95)]).toEqual([0, 1, 2]);
  expect([shortDay('2026-12-03'), dayWords('2026-12-22')]).toEqual(['12/3', '12/22 周二']);
});
