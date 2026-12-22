/**
 * The time a page reads, as one short text that its address can carry: `all`, the last hours or days (`24h`, `7d`), or
 * a stretch picked by hand (`2026-12-01_2026-12-07`, both days in it; `2026-12-01T06_2026-12-01T18` to the hour). Days
 * and hours are the browser's.
 */

/** From, and to but not into it, in ms. */
export type Span = readonly [from: number, to: number];

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface ReadyRange {
  readonly value: string;
  readonly name: string;
}

/** The stretches most pages offer ready to press. */
export const READY_RANGES: readonly ReadyRange[] = [
  { value: '24h', name: '24 小时' },
  { value: '7d', name: '7 天' },
  { value: '30d', name: '30 天' },
  { value: 'all', name: '全部' },
];

const LAST = /^(\d{1,4})([hd])$/;
const POINT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}))?$/;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

const two = (value: number) => String(value).padStart(2, '0');

function dayStart(ms: number, days = 0): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

function hourStart(ms: number, hours = 0): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + hours).getTime();
}

function atMidnight(ms: number): boolean {
  return dayStart(ms) === ms;
}

/** One end of a picked stretch: where it begins, or, with `past`, where the day or hour it names is over. */
function pointMs(text: string, past: boolean): number | null {
  const [, year, month, day, hour] = POINT.exec(text) ?? [];
  if (year === undefined) return null;
  const more = past ? 1 : 0;
  const [y, m, d] = [Number(year), Number(month) - 1, Number(day)];
  const date = hour === undefined ? new Date(y, m, d + more) : new Date(y, m, d, Number(hour) + more);
  return date.getTime();
}

/** The time `range` covers at `now`; null for all of it, which is also what an unreadable text says. */
export function rangeSpan(range: string, now: number): Span | null {
  const [, count, unit] = LAST.exec(range) ?? [];
  if (count !== undefined) {
    const last = Number(count) - 1;
    return unit === 'h' ? [hourStart(now, -last), hourStart(now, 1)] : [dayStart(now, -last), dayStart(now, 1)];
  }
  const [first = '', second = ''] = range.split('_');
  const [from, to] = [pointMs(first, false), pointMs(second, true)];
  return from === null || to === null || from >= to ? null : [from, to];
}

function pointText(ms: number, hours: boolean): string {
  const date = new Date(ms);
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return hours ? `${day}T${two(date.getHours())}` : day;
}

/** The text of a stretch picked by hand. */
export function rangeOf([from, to]: Span): string {
  const hours = !atMidnight(from) || !atMidnight(to);
  return `${pointText(from, hours)}_${pointText(to - 1, hours)}`;
}

/** 12/21, with the year when it is not the present one. */
export function shortDay(ms: number): string {
  const date = new Date(ms);
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === new Date().getFullYear() ? day : `${date.getFullYear()}/${day}`;
}

/** 12/21 周一, with the year when it is not the present one. */
export function dayWords(ms: number): string {
  return `${shortDay(ms)} 周${WEEKDAYS[new Date(ms).getDay()] ?? ''}`;
}

function hourWords(ms: number): string {
  const date = new Date(ms);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 12/21 周一; 12/1 – 12/7; 12/21 周一 08:00 – 14:00; 12/20 18:00 – 12/21 06:00. */
export function spanWords([from, to]: Span): string {
  const oneDay = dayStart(from) === dayStart(to - 1);
  if (atMidnight(from) && atMidnight(to)) return oneDay ? dayWords(from) : `${shortDay(from)} – ${shortDay(to - 1)}`;
  const end = atMidnight(to) ? '24:00' : hourWords(to);
  if (oneDay) return `${dayWords(from)} ${hourWords(from)} – ${end}`;
  return `${shortDay(from)} ${hourWords(from)} – ${shortDay(to - 1)} ${end}`;
}

/** What the page reads, in words: 最近 7 天, 全部, 12/1 – 12/7. */
export function rangeWords(range: string): string {
  const [, count, unit] = LAST.exec(range) ?? [];
  if (count !== undefined) return `最近 ${count} ${unit === 'h' ? '小时' : '天'}`;
  const span = rangeSpan(range, 0);
  return span === null ? '全部' : spanWords(span);
}

/** What a page offers to press: the ready stretches, and the one picked by hand while it is read. */
export function rangeChoices(range: string, ready: readonly ReadyRange[] = READY_RANGES): readonly ReadyRange[] {
  return ready.some((each) => each.value === range) ? ready : [...ready, { value: range, name: rangeWords(range) }];
}
