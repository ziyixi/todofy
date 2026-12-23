/** Calendar days as the owner has them: YYYY-MM-DD in their time zone. */
import { DAY_MS } from './limits.ts';

export const OWNER_TIME_ZONE = 'America/Los_Angeles';
const FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: OWNER_TIME_ZONE, dateStyle: 'short' });

/** The owner's day at a moment. */
export const ownerDay = (ms: number): string => FORMAT.format(ms);

const msOf = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/** Whether `day` is a day of the calendar: 2026-02-30 has the shape, but is none. */
export function isDay(day: string): boolean {
  if (!/^(19|20|21)\d\d-\d\d-\d\d$/.test(day)) return false;
  const ms = msOf(day);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/** The day `count` days after `day`. */
export function addDays(day: string, count: number): string {
  return new Date(msOf(day) + count * DAY_MS).toISOString().slice(0, 10);
}

/** The Monday of the week of `day`. */
export function weekOf(day: string): string {
  return addDays(day, -((new Date(msOf(day)).getUTCDay() + 6) % 7));
}
