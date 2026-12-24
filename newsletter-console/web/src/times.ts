/** Issue dates on the time axis: a date stands for its whole day in the browser's time, as the shared charts read it. */
import { rangeSpan, type HistoryBins, type LegendItem, type ReadyRange, type Span } from '@ziyixi/ui-charts';

/** The stretches the pages about many days offer: a run a day says little within 24 hours. */
export const RANGES: readonly ReadyRange[] = [
  { value: '7d', name: '7 天' },
  { value: '30d', name: '30 天' },
  { value: '90d', name: '90 天' },
  { value: 'all', name: '全部' },
];
export const USUAL = '30d';

/** What one column of a chart over the time stands for: 每天, or 每 7 天 where a long time puts days together. */
export const everyWords = (days: number): string => (days === 1 ? '每天' : `每 ${days} 天`);

const two = (value: number): string => String(value).padStart(2, '0');

/** When an issue date begins, in ms; NaN for no date. */
export function dayStart(date: string | undefined): number {
  const [year, month, day] = (date ?? '').split('-').map(Number);
  return new Date(year ?? NaN, (month ?? NaN) - 1, day ?? NaN).getTime();
}

export function dateOf(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Every day from `first` to `last`, both in it, as dates. */
export function datesBetween(first: string, last: string): string[] {
  const [from, to] = [dayStart(first), dayStart(last)];
  const dates: string[] = [];
  // Not in steps of 24 hours: a day is 23 or 25 of them when the clocks change.
  for (let at = from; at <= to; at = new Date(at).setDate(new Date(at).getDate() + 1)) dates.push(dateOf(at));
  return dates;
}

export const inSpan = (date: string | undefined, span: Span | null): boolean => {
  const at = dayStart(date);
  return span === null || (at >= span[0] && at < span[1]);
};

/** The first and the last date of the time a page reads; empty ends for all of it. */
export function datesOf(range: string, now: number): { first: string; last: string } {
  const span = rangeSpan(range, now);
  return span === null ? { first: '', last: '' } : { first: dateOf(span[0]), last: dateOf(span[1] - 1) };
}

/** The names of what the chosen time holds: a model last used in summer is no part of this week's legend. */
export const legendIn = ({ at, series }: HistoryBins, span: Span | null): LegendItem[] =>
  series
    .filter(({ values }) =>
      at.some((start, index) => values[index] && (span === null || (start >= span[0] && start < span[1]))),
    )
    .map(({ name, colour = 1 }) => ({ name, colour }));
