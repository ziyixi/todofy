/** How long was read on each of the last days, by book; a press on a day says which books. */
import { bars, chartBox, columns, monthDay, openDetail, type ColumnSeries } from '@ziyixi/ui-charts';
import { emptyState } from '@ziyixi/ui-dom';
import type { ReadingDay } from '@ziyixi/proto/books/ui/v1/reading_pb';
import { dayOf } from '../reading.ts';
import { bookId } from '../text.ts';
import { DAYS, type Library } from './library.ts';
import { timeWords } from './words.ts';

const DAY_MS = 86_400_000;
/** Books with a colour of their own; the rest share one. */
const NAMED = 4;

export const secondsOf = (days: readonly ReadingDay[]): number =>
  days.reduce((sum, { readSeconds }) => sum + readSeconds, 0);

const lastDays = (now: number): string[] =>
  Array.from({ length: DAYS }, (_, k) => dayOf(now - (DAYS - 1 - k) * DAY_MS));

function titleOf(library: Library, book: string): string {
  return library.books.get(bookId(book))?.title ?? '已经删掉的书';
}

function dayWindow(library: Library, day: string): void {
  const read = library.days.filter((each) => each.day === day).sort((a, b) => b.readSeconds - a.readSeconds);
  const parts = read.map(({ book, readSeconds, letterCount }) => ({
    name: titleOf(library, book),
    value: readSeconds,
    text: timeWords(readSeconds),
    sub: `${letterCount.toLocaleString('zh-CN')} 字`,
  }));
  const title = `${String(Number(day.slice(5, 7)))} 月 ${String(Number(day.slice(8)))} 日读了 ${timeWords(secondsOf(read))}`;
  const body = parts.length === 0 ? emptyState('这一天没有读书') : chartBox(bars({ label: title, parts }));
  openDetail(title, body);
}

/** The chart of the last days. */
export function daysChart(library: Library, now: number): HTMLElement {
  const days = lastDays(now);
  const totals = new Map<string, number>();
  for (const { book, readSeconds } of library.days) totals.set(book, (totals.get(book) ?? 0) + readSeconds);
  if (totals.size === 0) return emptyState('最近 30 天还没有读过', '打开一本书，读了多久会记在这里。');
  const ranked = [...totals].sort((a, b) => b[1] - a[1]).map(([book]) => book);
  const named = ranked.slice(0, ranked.length === NAMED + 1 ? NAMED + 1 : NAMED);
  // A scale of hours once a day passes one and a half, of minutes before.
  const longest = Math.max(...days.map((day) => secondsOf(library.days.filter((each) => each.day === day))));
  const [unit, words] = longest > 5400 ? ([3600, '小时'] as const) : ([60, '分钟'] as const);
  const lengths = (holds: (book: string) => boolean): number[] =>
    days.map((day) => secondsOf(library.days.filter((each) => each.day === day && holds(each.book))) / unit);
  const series: ColumnSeries[] = named.map((book) => ({
    name: titleOf(library, book),
    values: lengths((each) => each === book),
  }));
  if (ranked.length > named.length)
    series.push({ name: '其他书', values: lengths((each) => !named.includes(each)), colour: 'neutral' });
  return chartBox(
    columns({
      label: '最近 30 天每天读了多久',
      at: days.map((day) => monthDay(new Date(`${day}T12:00:00`).getTime())),
      series,
      height: 190,
      every: 7,
      format: (value) => (value === 0 ? '0' : `${String(Math.round(value * 10) / 10)} ${words}`),
      pick: (index) => dayWindow(library, days[index] ?? ''),
    }),
  );
}
