/**
 * Calendar days as YYYY-MM-DD in the browser's zone, what the kit's date controls read and write: plain functions,
 * shared by the React kit and the plain-DOM builders.
 */
import { KIT_WORDS, type KitLanguage, type KitWords } from './language.ts';

/** A calendar day as YYYY-MM-DD in the browser's zone. */
export function dayOf(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${String(date.getFullYear())}-${month}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Noon of a day, so adding days never trips over a daylight-saving change. */
function noon(day: string): Date {
  return new Date(`${day}T12:00:00`);
}

/** The day's place in its week, Sunday 0. */
export function weekdayOf(day: string): number {
  return noon(day).getDay();
}

/** `day` moved by `days` calendar days. */
export function shiftDay(day: string, days: number): string {
  const date = noon(day);
  date.setDate(date.getDate() + days);
  return dayOf(date);
}

/** `day` moved by `months`, kept inside the target month (31 March − 1 month = 28/29 February). */
export function shiftMonth(day: string, months: number): string {
  const date = noon(`${day.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + months);
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(Number(day.slice(8)), last));
  return dayOf(date);
}

/** The 42 days (six weeks, Sunday first) a month's grid shows for `month` (YYYY-MM). */
export function monthDays(month: string): string[] {
  const first = `${month}-01`;
  const start = shiftDay(first, -weekdayOf(first));
  return Array.from({ length: 42 }, (_, index) => shiftDay(start, index));
}

/** The arrow, Home/End or PageUp/PageDown key's day from `day` in a month grid, or null for any other key. */
export function stepDay(key: string, day: string): string | null {
  const weekday = weekdayOf(day);
  switch (key) {
    case 'ArrowLeft':
      return shiftDay(day, -1);
    case 'ArrowRight':
      return shiftDay(day, 1);
    case 'ArrowUp':
      return shiftDay(day, -7);
    case 'ArrowDown':
      return shiftDay(day, 7);
    case 'Home':
      return shiftDay(day, -weekday);
    case 'End':
      return shiftDay(day, 6 - weekday);
    case 'PageUp':
      return shiftMonth(day, -1);
    case 'PageDown':
      return shiftMonth(day, 1);
    default:
      return null;
  }
}

/** A day in `words`, with the year when it is not `today`'s year. */
export function dayWords(words: KitWords, day: string, today: string): string {
  return words.day(noon(day), day.slice(0, 4) !== today.slice(0, 4));
}

/** 12月12日 周六 (Sat, Dec 12 in English), with the year when it is not this year's. */
export function dayLabel(day: string, today = dayOf(new Date()), language: KitLanguage = 'zh'): string {
  return dayWords(KIT_WORDS[language], day, today);
}
