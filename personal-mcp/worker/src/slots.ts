/**
 * The fixed times of day at which a channel's alarms ring (docs/assistant-switch.md "Fixed times"). The owner sets them, so
 * they are kept here and never in the code: one alarm at each time, every day, and what is due on which day is left to
 * the tasks' own crons. A task is handed out at its slot, the first one at or after its time, so whether it is late is
 * counted from there (`limitsOf`). A channel without any has alarms worked out from its tasks' times (alarms.ts).
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import { clockLater, clockMinutes, comesDaily, lastDue, nextDue, OWNER_TIME_ZONE, type Schedule } from './cron.ts';

export type SlotStorage = Pick<DurableObjectStorage, 'sql'>;

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
export const SLOT_ZONE = OWNER_TIME_ZONE;
/** Of one channel. */
export const SLOTS_MAX = 24;
export const SLOT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/**
 * A task due this many minutes after a slot is surely handed out there: it may start seven minutes early
 * (schedules.ts EARLY_MS), while the alarm may ring five too early (alarms.ts DRIFT_MINUTES).
 */
export const SLOT_SPARE_MINUTES = 2;
/** The day's last alarm may ring late, and works through its tasks one by one. */
export const LAST_SLOT_MINUTES = 60;
/** How long after its time a run is worth making up where nobody said: one day's until the next day's come. */
export const DAILY_VALID_MINUTES = 12 * 60;
/** And that of a task that does not come tomorrow: until the same time of the next day, with an hour to spare. */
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

const minuteOf = (time: string): number => {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return hour * 60 + minute;
};
export const clockTime = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The slot that hands out what is due at `minute` of the day: past the last one, the next day's first. */
export function slotAt(times: readonly string[], minute: number): string | undefined {
  return times.find((time) => minuteOf(time) + SLOT_SPARE_MINUTES >= minute) ?? times[0];
}

const daily = (time: string): Schedule => {
  const minute = minuteOf(time);
  return { cron: `${minute % 60} ${Math.floor(minute / 60)} * * *`, zone: SLOT_ZONE };
};

/** When the alarm rings that hands out what is due at `due`: `due` itself where there is no slot, or just before it. */
export function slotFrom(times: readonly string[], due: number): number {
  const after = due - SLOT_SPARE_MINUTES * MINUTE_MS - 1;
  const rings = times.flatMap((time) => nextDue(daily(time), after) ?? []);
  return rings.length === 0 ? due : Math.max(due, Math.min(...rings));
}

/** The last slot of the day `due` is on, which may be before it. */
function lastSlot(times: readonly string[], due: number): number {
  const midnight = nextDue({ cron: '0 0 * * *', zone: SLOT_ZONE }, due) ?? due;
  return Math.max(...times.flatMap((time) => lastDue(daily(time), midnight - 1) ?? []));
}

/** The registry's rule for how long a run is worth making up. */
export interface Limits {
  readonly grace_minutes: number;
  readonly valid_minutes: number;
  /** 1 where nobody set `valid_minutes`: it then goes by how often the task comes. */
  readonly valid_default: number;
}

export const defaultMinutes = (schedule: Schedule): number =>
  comesDaily(schedule) ? DAILY_VALID_MINUTES : RARE_VALID_MINUTES;

function defaultEnd(schedule: Schedule, due: number, times: readonly string[]): number {
  if (!comesDaily(schedule)) return clockLater(due, RARE_VALID_MINUTES, SLOT_ZONE);
  if (times.length === 0) return due + DAILY_VALID_MINUTES * MINUTE_MS;
  return lastSlot(times, due) + LAST_SLOT_MINUTES * MINUTE_MS;
}

/**
 * From when on the run due at `due` is late, and until when it is worth doing: never past the task's next time, and with
 * fixed times never before the slot that hands it out.
 */
export function limitsOf(rule: Limits, schedule: Schedule, due: number, times: readonly string[]) {
  const late = slotFrom(times, due) + rule.grace_minutes * MINUTE_MS;
  const end = rule.valid_default === 1 ? defaultEnd(schedule, due, times) : due + rule.valid_minutes * MINUTE_MS;
  const valid_until = Math.min(
    times.length === 0 ? end : Math.max(end, late),
    nextDue(schedule, due) ?? Number.POSITIVE_INFINITY,
  );
  return { late_at: Math.min(late, valid_until), valid_until };
}

/** A time of a task between two slots. */
export interface OffSlot {
  time: string;
  /** The slot closest to it, before or after. */
  nearest: string;
  /** The slot that hands it out as it stands. */
  done_at: string;
  /** Only there when that is the day after. */
  next_day?: true;
}

/** The times of `schedule` that are not a slot, in the slots' zone; none without fixed times. */
export function offSlots(schedule: Schedule, times: readonly string[], now: number): OffSlot[] {
  if (times.length === 0) return [];
  return clockMinutes(schedule, SLOT_ZONE, now)
    .filter((minute) => !times.includes(clockTime(minute)))
    .map((minute) => {
      const away = (time: string): number => {
        const distance = Math.abs(minuteOf(time) - minute);
        return Math.min(distance, DAY_MINUTES - distance);
      };
      const nearest = times.reduce((best, time) => (away(time) <= away(best) ? time : best));
      const done_at = slotAt(times, minute) ?? nearest;
      const next_day = minuteOf(done_at) + SLOT_SPARE_MINUTES < minute;
      return { time: clockTime(minute), nearest, done_at, ...(next_day ? { next_day } : {}) };
    });
}
