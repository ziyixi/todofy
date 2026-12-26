/**
 * The fixed times of day at which a channel's alarms ring (docs/assistant-switch.md "Fixed times"). The owner sets them, so
 * they are kept here and never in the code: one alarm at each time, every day, and what is due on which day is left to
 * the tasks' own crons. A run is handed out at its slot, the first one at or after its time, so whether it is late is
 * counted from there (`limitsOf`). A channel without any has alarms worked out from its tasks' times (alarms.ts).
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import {
  clockLater,
  lastDue,
  localTime,
  midnightAfter,
  nextDue,
  nextRound,
  OWNER_TIME_ZONE,
  type Schedule,
} from './cron.ts';

export type SlotStorage = Pick<DurableObjectStorage, 'sql'>;

const MINUTE_MS = 60_000;
export const SLOT_ZONE = OWNER_TIME_ZONE;
/** Of one channel. */
export const SLOTS_MAX = 24;
export const SLOT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** An alarm may ring this much too early (alarms.ts DRIFT_MINUTES). */
const EARLY_RING_MINUTES = 5;
/**
 * A run due this many minutes after a slot is surely handed out there: it may start seven minutes early
 * (schedules.ts EARLY_MS), while the alarm may ring five too early.
 */
export const SLOT_SPARE_MINUTES = 2;
/** An alarm may ring late, and works through its tasks one by one: what waited for it is still handed out so long after. */
export const LATE_RING_MINUTES = 60;
/** How long after its time a run is worth making up where nobody said, and the next one comes by tomorrow. */
export const DAILY_VALID_MINUTES = 12 * 60;
/** And where it does not: until the same time of the next day, with an hour to spare. */
export const RARE_VALID_MINUTES = 25 * 60;

export interface ChannelSlots {
  channel: string;
  /** HH:MM in `time_zone`, in order. */
  times: string[];
  time_zone: string;
}
type SlotRow = { channel: string; times: string };

export class SlotStore {
  private readonly storage: SlotStorage;

  constructor(storage: SlotStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS channel_slots (
        channel TEXT PRIMARY KEY,
        times TEXT NOT NULL,
        changed_at INTEGER NOT NULL
      );
    `);
  }

  all(): ChannelSlots[] {
    return this.storage.sql
      .exec<SlotRow>('SELECT channel, times FROM channel_slots ORDER BY channel')
      .toArray()
      .map(({ channel, times }) => ({ channel, times: times.split(' '), time_zone: SLOT_ZONE }));
  }

  /** The times of `channel` in order; none when its alarms follow its tasks. */
  of(channel: string): string[] {
    return this.all().find((slots) => slots.channel === channel)?.times ?? [];
  }

  /** Sets the whole list of `channel`; an empty one takes its fixed times away. */
  set(channel: string, times: readonly string[], now: number): void {
    if (times.some((time) => !SLOT_TIME.test(time)) || times.length > SLOTS_MAX)
      throw new ProtocolError(-32602, `Times are HH:MM, at most ${SLOTS_MAX} of a channel. Nothing was changed.`);
    if (times.length === 0) this.storage.sql.exec('DELETE FROM channel_slots WHERE channel=?', channel);
    else
      this.storage.sql.exec(
        'INSERT OR REPLACE INTO channel_slots (channel, times, changed_at) VALUES (?,?,?)',
        channel,
        [...new Set(times)].sort().join(' '),
        now,
      );
  }
}

/** HH:MM of a minute of the day. */
export const clockText = (minute: number): string =>
  [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, '0')).join(':');
/** HH:MM of the instant `at`. */
const clockTime = (at: number): string => {
  const { hour, minute } = localTime(at, SLOT_ZONE);
  return clockText(hour * 60 + minute);
};

const daily = (time: string): Schedule => {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return { cron: `${minute} ${hour} * * *`, zone: SLOT_ZONE };
};
/** The first of `times` after `at`; Infinity without any. */
const slotAfter = (times: readonly string[], at: number): number =>
  Math.min(...times.flatMap((time) => nextDue(daily(time), at) ?? []));

/** The first alarm close enough to the due time that had not already rung when the reminder was set. */
export function firstSlotOf(times: readonly string[], due: number, earliest?: number): number | null {
  const after = due - SLOT_SPARE_MINUTES * MINUTE_MS - 1;
  return times.length === 0 ? null : slotAfter(times, Math.max(after, earliest ?? after));
}

/** The clock time at which what is due at `due` is done. */
export const doneAt = (times: readonly string[], due: number, earliest?: number): string =>
  clockTime(firstSlotOf(times, due, earliest) ?? due);

/** From when on what is due at `due` waits for no alarm any more. */
export const slotFrom = (times: readonly string[], due: number, earliest?: number): number =>
  Math.max(due, firstSlotOf(times, due, earliest) ?? due);

/** The registry's rule for how long a run is worth making up. */
export interface Limits {
  readonly grace_minutes: number;
  readonly valid_minutes: number;
  /** 1 where nobody set `valid_minutes`: it then goes by when the task comes next. */
  readonly valid_default: number | null;
}

/** Until the last alarm of the day it is handed out on has done its work, and before one of the next day can ring. */
function dayEnd(times: readonly string[], due: number): number {
  const midnight = midnightAfter(slotFrom(times, due), SLOT_ZONE);
  const last = Math.max(...times.flatMap((time) => lastDue(daily(time), midnight - 1) ?? []));
  return Math.min(last + LATE_RING_MINUTES * MINUTE_MS, slotAfter(times, last) - EARLY_RING_MINUTES * MINUTE_MS);
}

/** The end of a run nobody set one for: that of its day where the next one comes by tomorrow, else a day and an hour. */
function defaultEnd(due: number, next: number, times: readonly string[]): number {
  if (next >= midnightAfter(due, SLOT_ZONE, 2)) return clockLater(due, RARE_VALID_MINUTES, SLOT_ZONE);
  return times.length === 0 ? due + DAILY_VALID_MINUTES * MINUTE_MS : dayEnd(times, due);
}

/**
 * From when on the run due at `due` is late, and until when it is worth doing: never past the task's next time, and one
 * that waits for a slot not before the alarm there had its time.
 */
export function limitsOf(rule: Limits, schedule: Schedule, due: number, times: readonly string[], earliest?: number) {
  const next = nextDue(schedule, due) ?? Number.POSITIVE_INFINITY;
  const slot = slotFrom(times, due, earliest);
  const end = rule.valid_default === 1 ? defaultEnd(due, next, times) : due + rule.valid_minutes * MINUTE_MS;
  const waited = slot > due ? slot + LATE_RING_MINUTES * MINUTE_MS : end;
  const valid_until = Math.min(Math.max(end, waited), next);
  return { late_at: Math.min(slot + rule.grace_minutes * MINUTE_MS, valid_until), valid_until };
}

/** A time of a task between two slots. */
export interface OffSlot {
  time: string;
  /** The slot closest to it, before or after; for a reminder, of those still to come. */
  nearest: string;
  /** Only there when that is not on the same day. */
  nearest_day?: 'before' | 'after';
  /** The slot that hands it out as it stands. */
  done_at: string;
  /** Only there when that is not on the same day. */
  done_day?: 'after';
}

/** The times of `schedule` that are not a slot, in the slots' zone; none without fixed times. */
export function offSlots(schedule: Schedule, times: readonly string[], now: number, earliest = now): OffSlot[] {
  if (times.length === 0) return [];
  const { once } = schedule;
  return (once === undefined ? nextRound(schedule, now) : [once])
    .filter((due) => !times.includes(clockTime(due)))
    .map((due) => {
      // A reminder cannot be moved to a time that is past, nor wait for an alarm that has rung.
      const done = firstSlotOf(times, due, once === undefined ? undefined : earliest) ?? due;
      const before = Math.max(...times.flatMap((time) => lastDue(daily(time), due) ?? []));
      const nearest = due - before < Math.abs(done - due) && (once === undefined || before > now) ? before : done;
      const midnight = midnightAfter(due, SLOT_ZONE);
      return {
        time: clockTime(due),
        nearest: clockTime(nearest),
        ...(nearest >= midnight ? { nearest_day: 'after' as const } : {}),
        ...(midnightAfter(nearest, SLOT_ZONE) < midnight ? { nearest_day: 'before' as const } : {}),
        done_at: clockTime(done),
        ...(done >= midnight ? { done_day: 'after' as const } : {}),
      };
    });
}
