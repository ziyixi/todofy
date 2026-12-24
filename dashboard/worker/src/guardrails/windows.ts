/**
 * The day the ops policy's caps count in (docs/design.md §14), in its IANA time zone through Intl, so a daylight-saving
 * change moves no day boundary. A midnight a change skips moves forward by the gap; one it repeats is its first
 * occurrence. Pure: every function takes the instant it judges.
 */
import type { PolicySection } from '../ops-policy.ts';
import { DAY_MS, startOfUtcDay } from '../time.ts';

/** A local calendar date. */
interface LocalDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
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
function localDate(zone: string, ms: number): LocalDate {
  const wall = new Date(wallClock(zone, ms));
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() };
}

/**
 * The instant `date` starts on `zone`'s clock: of the offsets a day before and after, the earliest that gives midnight;
 * in a gap none does, and the offset before it moves the time past it.
 */
function startOfDate(zone: string, date: LocalDate): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day);
  const before = wall - offsetAt(zone, wall - DAY_MS);
  const after = wall - offsetAt(zone, wall + DAY_MS);
  const exact = [before, after].filter((at) => wallClock(zone, at) === wall).sort((a, b) => a - b);
  return exact[0] ?? before;
}

/** The start of the day the caps count in: 00:00 UTC, or the first instant of the local date in the policy's zone. */
export function capDayStart(policy: Pick<PolicySection, 'cap_day' | 'time_zone'>, now: number): number {
  return policy.cap_day === 'utc'
    ? startOfUtcDay(now)
    : startOfDate(policy.time_zone, localDate(policy.time_zone, now));
}
