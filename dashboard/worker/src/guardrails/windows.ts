/**
 * The ops policy's local times (docs/design.md §14): its check-in windows, the slots a round is expected at and the
 * day its caps count in, in the policy's IANA time zone through Intl, so a daylight-saving change moves no slot and
 * no day boundary. A wall time a change skips (spring forward) moves forward by the gap, with the offset before it
 * (02:30 becomes 03:30); one it repeats (fall back) is its first occurrence. Pure: every function takes the instant it
 * judges.
 */
import type { CheckInWindow, PolicySection } from '../ops-policy.ts';
import { DAY_MS, MINUTE_MS, startOfUtcDay } from '../time.ts';

/** A local calendar date. */
export interface LocalDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** A slot of a check-in window: its scheduled instant and the span check-ins are accepted in. */
export interface Slot {
  readonly at: number;
  readonly opens: number;
  readonly closes: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function format(zone: string): Intl.DateTimeFormat {
  let found = formats.get(zone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(zone, found);
  }
  return found;
}

/** The wall clock of `ms` in `zone`, as the UTC instant with the same fields (seconds precision). */
function wallClock(zone: string, ms: number): number {
  const parts: Record<string, number> = {};
  for (const part of format(zone).formatToParts(ms)) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
}

/** How far `zone`'s wall clock is ahead of UTC at `ms`. */
function offsetAt(zone: string, ms: number): number {
  return wallClock(zone, ms) - Math.floor(ms / 1000) * 1000;
}

/** The local date of `ms` in `zone`. */
export function localDate(zone: string, ms: number): LocalDate {
  const wall = new Date(wallClock(zone, ms));
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() };
}

/** The local date `days` after `date`. */
export function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/**
 * The instant `zone`'s clock reads `minutes` after midnight of `date`: of the offsets a day before and after, the
 * earliest that gives exactly that wall time; in a gap none does, and the offset before it moves the time past it.
 */
export function zonedInstant(zone: string, date: LocalDate, minutes: number): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day) + minutes * MINUTE_MS;
  const before = wall - offsetAt(zone, wall - DAY_MS);
  const after = wall - offsetAt(zone, wall + DAY_MS);
  const exact = [before, after].filter((at) => wallClock(zone, at) === wall).sort((a, b) => a - b);
  return exact[0] ?? before;
}

/** Minutes after midnight of an `HH:MM`. */
export function minutesOf(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/** The slots of `window` on `date`, by their scheduled instant. */
export function slotsOn(window: CheckInWindow, zone: string, date: LocalDate): Slot[] {
  return window.at
    .map((at) => zonedInstant(zone, date, minutesOf(at)))
    .sort((a, b) => a - b)
    .map((at) => ({
      at,
      opens: at - window.open_before_minutes * MINUTE_MS,
      closes: at + window.close_after_minutes * MINUTE_MS,
    }));
}

/** The slot whose window holds `now` (a window may reach into the next or the previous day); null outside them all. */
export function slotAt(window: CheckInWindow, zone: string, now: number): Slot | null {
  const today = localDate(zone, now);
  for (const days of [-1, 0, 1]) {
    const slot = slotsOn(window, zone, addDays(today, days)).find((entry) => entry.opens <= now && now <= entry.closes);
    if (slot !== undefined) return slot;
  }
  return null;
}

/** Days of slots slotsBetween looks at, at most: far beyond any threshold of missed rounds. */
export const SLOT_DAYS_MAX = 62;

/** The slots whose window opened after `after` and whose scheduled instant is at most `until`, oldest first. */
export function slotsBetween(window: CheckInWindow, zone: string, after: number, until: number): Slot[] {
  const first = Math.max(after, until - SLOT_DAYS_MAX * DAY_MS);
  const slots: Slot[] = [];
  const last = localDate(zone, until);
  for (let date = addDays(localDate(zone, first), -1), n = 0; n <= SLOT_DAYS_MAX + 2; date = addDays(date, 1), n++) {
    for (const slot of slotsOn(window, zone, date)) if (slot.opens > after && slot.at <= until) slots.push(slot);
    if (date.year === last.year && date.month === last.month && date.day === last.day) break;
  }
  return slots;
}

/** The start of the day the caps count in: 00:00 UTC, or the first instant of the local date in the policy's zone. */
export function capDayStart(policy: Pick<PolicySection, 'cap_day' | 'time_zone'>, now: number): number {
  return policy.cap_day === 'utc'
    ? startOfUtcDay(now)
    : zonedInstant(policy.time_zone, localDate(policy.time_zone, now), 0);
}
