/**
 * Home's status history (docs/design.md §21): how each monitored entry stood at every half-hour tick, one row per UTC
 * day. The tick writes its slot from the same states the home view shows (evaluate.ts entryState); a refresh between
 * ticks writes nothing, so a day has at most 48 observations per entry.
 *
 * A day holds, per entry, 48 letters (LEVEL_LETTERS; `-` for a slot no tick wrote) and how many ticks each reason held.
 * Entries without a level of their own (link, unmonitored) are left out.
 */
import { LEVEL_RANK, type EntryState, type RollupLevel } from './api-types.ts';
import type { ReadRows } from './items/audit.ts';
import { DAY_MS, MINUTE_MS, startOfUtcDay, utcDay } from './time.ts';

/** Days kept. */
export const STATUS_DAYS_KEPT = 90;
const SLOT_MS = 30 * MINUTE_MS;
export const SLOTS_PER_DAY = DAY_MS / SLOT_MS;
/** An entry's distinct reasons kept per day; later ones count as `other`. */
export const REASONS_MAX = 6;
const OTHER = 'other';
/** A slot no tick wrote. */
export const NO_SLOT = '-';
const EMPTY = NO_SLOT.repeat(SLOTS_PER_DAY);
/** A stored slot's letter per level. */
export const LEVEL_LETTERS: Readonly<Record<RollupLevel, string>> = {
  ok: 'o',
  held: 'h',
  warning: 'w',
  unknown: 'u',
  critical: 'c',
};
const LEVELS = Object.keys(LEVEL_LETTERS) as RollupLevel[];
const levelOf = (letter: string | undefined): RollupLevel | null =>
  LEVELS.find((level) => LEVEL_LETTERS[level] === letter) ?? null;

/** HomeState's status history table (the backup copies it). */
export const STATUS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS status_days (
    day TEXT PRIMARY KEY,
    doc TEXT NOT NULL CHECK (length(doc) <= 65536)
  )`,
];

/** One entry's day as stored. */
export interface EntryDay {
  /** SLOTS_PER_DAY letters. */
  readonly slots: string;
  /** Ticks per reason, for the ticks that were not ok. */
  readonly reasons: Readonly<Record<string, number>>;
}

/** One stored day: its entries by id. */
export interface StatusDay {
  readonly day: string;
  readonly entries: Readonly<Record<string, EntryDay>>;
}

const NO_DAY: EntryDay = { slots: EMPTY, reasons: {} };

/** The entry's day with this tick's state in `slot`; the worse one stays when a second tick writes the same slot. */
export function withTick(before: EntryDay, slot: number, level: RollupLevel, reason: string | null): EntryDay {
  const held = levelOf(before.slots[slot]);
  if (held !== null && LEVEL_RANK[held] >= LEVEL_RANK[level]) return before;
  const slots = before.slots.slice(0, slot) + LEVEL_LETTERS[level] + before.slots.slice(slot + 1);
  if (level === 'ok' || reason === null) return { slots, reasons: before.reasons };
  const key = reason in before.reasons || Object.keys(before.reasons).length < REASONS_MAX ? reason : OTHER;
  return { slots, reasons: { ...before.reasons, [key]: (before.reasons[key] ?? 0) + 1 } };
}

/** HomeState's reader and writer of `status_days`. */
export class StatusDays {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  /** The tick at `now`: every entry's state into its slot of the day. */
  record(states: readonly EntryState[], now: number): void {
    const day = utcDay(now);
    const slot = Math.floor((now - startOfUtcDay(now)) / SLOT_MS);
    const entries = { ...this.days(day, day)[0]?.entries };
    for (const { id, level, reason } of states) {
      if (level === 'link' || level === 'unmonitored') continue;
      entries[id] = withTick(entries[id] ?? NO_DAY, slot, level, reason);
    }
    this.sql.exec(
      'INSERT INTO status_days (day, doc) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET doc = excluded.doc',
      day,
      JSON.stringify(entries),
    );
  }

  /** The stored days from `first` to `last`, both included, oldest first. */
  days(first: string, last: string): StatusDay[] {
    return this.readRows<{ day: string; doc: string }>(
      'SELECT day, doc FROM status_days WHERE day >= ? AND day <= ? ORDER BY day',
      first,
      last,
    ).map((row) => ({ day: row.day, entries: JSON.parse(row.doc) as StatusDay['entries'] }));
  }

  /** The Alarm's retention. */
  prune(now: number): void {
    this.sql.exec('DELETE FROM status_days WHERE day < ?', utcDay(now - STATUS_DAYS_KEPT * DAY_MS));
  }
}
