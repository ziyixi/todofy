/** How much was practised lately, day by day and piece by piece. */
import type { ColumnSeries } from '@ziyixi/ui-charts';
import { dayOf, practiceDays, practiceOf, type Piece } from '../piece.ts';

/** Five weeks: long enough to see a habit, and each day still wide enough for a finger. */
export const DAYS = 35;
/** The pieces with a colour of their own; the rest are put together. */
const NAMED = 5;
/** As many blocks as can be told apart in the line under a small card. */
const BLOCKS = 60;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export interface Practice {
  readonly days: readonly string[];
  /** Seconds a day, by piece. */
  readonly pieces: readonly { readonly title: string; readonly seconds: readonly number[] }[];
}

/** The day so many days ago on the owner's calendar: a day may have 23 or 25 hours, so hours are not counted off. */
function dayBack(back: number, now: number): string {
  const today = new Date(now);
  return dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back, 12).getTime());
}

/** The last days, oldest first. */
export const lastDays = (count: number, now: number): string[] =>
  Array.from({ length: count }, (_, k) => dayBack(count - 1 - k, now));

const sum = (values: readonly number[]): number => values.reduce((all, value) => all + value, 0);

export function practiceIn(pieces: readonly Piece[], count: number, now: number): Practice {
  const days = lastDays(count, now);
  const rows = pieces
    .map((piece) => {
      const practice = new Map(practiceDays(practiceOf(piece)));
      return { title: piece.title, seconds: days.map((day) => practice.get(day) ?? 0) };
    })
    .filter(({ seconds }) => sum(seconds) > 0)
    .sort((a, b) => sum(b.seconds) - sum(a.seconds));
  return { days, pieces: rows };
}

export const totals = ({ days, pieces }: Practice): number[] =>
  days.map((_, k) => sum(pieces.map(({ seconds }) => seconds[k] ?? 0)));

/** Days in a row with practice, up to today; a day that is not over yet breaks nothing. */
export function streak(pieces: readonly Piece[], now: number): number {
  const played = new Set(pieces.flatMap((piece) => practiceDays(practiceOf(piece)).map(([day]) => day)));
  const from = played.has(dayBack(0, now)) ? 0 : 1;
  let count = 0;
  while (played.has(dayBack(from + count, now))) count++;
  return count;
}

/** Seconds a bar along a piece; in a long one some neighbours make one block, with what each of them got. */
export function blocksOf(seconds: readonly number[], bars: number): number[] {
  const each = Math.max(1, Math.ceil(bars / BLOCKS));
  return Array.from({ length: Math.ceil(bars / each) }, (_, k) => {
    const own = Math.min(each, bars - k * each);
    return sum(seconds.slice(k * each, k * each + own)) / own;
  });
}

export const minutes = (seconds: number): number => (seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : 0);
/** A value of the chart in words. It is rounded only here, so a day's pieces add up to what is written of the day. */
export const minuteWords = (value: number): string => `${String(minutes(Math.round(value * 60)))} 分钟`;

/** The chart's series, in minutes and parts of them: the pieces practised most, then the others together. */
export function seriesOf({ days, pieces }: Practice): ColumnSeries[] {
  const whole = pieces.length > NAMED + 1 ? pieces.slice(0, NAMED) : pieces;
  const rest = pieces.slice(whole.length);
  const inMinutes = (seconds: readonly number[]): number[] => seconds.map((each) => each / 60);
  const named = whole.map(({ title, seconds }) => ({ name: title, values: inMinutes(seconds) }));
  if (rest.length === 0) return named.length > 0 ? named : [{ name: '练琴', values: days.map(() => 0) }];
  const others = days.map((_, k) => sum(rest.map(({ seconds }) => seconds[k] ?? 0)));
  return [...named, { name: `其他 ${String(rest.length)} 首`, values: inMinutes(others), colour: 'neutral' }];
}

/** 12/21, and 12/21 周一 for a day looked at. */
export const shortDay = (day: string): string => `${String(Number(day.slice(5, 7)))}/${String(Number(day.slice(8)))}`;
export const dayWords = (day: string): string =>
  `${shortDay(day)} ${WEEKDAYS[new Date(`${day}T12:00:00`).getDay()] ?? ''}`;
