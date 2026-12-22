/**
 * What was written into each namespace on each UTC day (README "Daily history"): the console's daily charts and the
 * second copies' days read it. Each successful write adds its objects and bytes as it happens, whichever way it came
 * (an application key, a fixed backup key or BackupObjects), and each write that did not go through counts as a failure.
 * A cleanup manifest Storage writes itself is no copy and is not counted.
 *
 * Two sources fill in the days before the counting began, never above what they show: the keys' own daily counts
 * (`usage_daily`, once, when the table is made) and the backup folders a retention plan lists (copy-retention.ts), whose
 * names carry the day. Such a row has `counted` 0 until a write of its day is counted.
 */
import type { Store } from './store.ts';
import { DAY_MS, utcDay } from './usage.ts';

/** Days of `write_days` kept, as of `namespace_days` (quota.ts). */
export const WRITE_DAYS_KEPT = 365;

export type WriteDay = {
  readonly day: string;
  readonly namespace: string;
  readonly objects: number;
  readonly bytes: number;
  readonly failures: number;
  /** Milliseconds of the newest write; 0 when it is not known. */
  readonly last_time: number;
};

/** One complete backup a listing of a namespace showed. */
export interface ListedCopy {
  /** The UTC day its job started. */
  readonly day: string;
  readonly objects: number;
  readonly bytes: number;
  /** Milliseconds of its newest file. */
  readonly time: number;
}

export class WriteDays {
  private readonly sql: SqlStorage;
  private prunedDay = '';

  /** `fixed`: the namespaces of the clients `clients` has no row for (fixed-clients.ts). */
  constructor(sql: SqlStorage, store: Pick<Store, 'writesByDay'>, fixed: ReadonlyMap<string, string>) {
    this.sql = sql;
    const made =
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_days'").toArray().length > 0;
    sql.exec(`CREATE TABLE IF NOT EXISTS write_days (
      day TEXT NOT NULL, namespace TEXT NOT NULL, objects INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, last_time INTEGER NOT NULL DEFAULT 0, counted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, namespace)
    ) WITHOUT ROWID`);
    if (made) return;
    for (const row of store.writesByDay()) {
      const namespace = row.namespace ?? fixed.get(row.client_id);
      if (namespace !== undefined) this.add({ ...row, namespace, last_time: 0 }, 0);
    }
  }

  private add(row: WriteDay, counted: 0 | 1): void {
    this.sql.exec(
      `INSERT INTO write_days(day, namespace, objects, bytes, failures, last_time, counted) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, namespace) DO UPDATE SET objects = objects + excluded.objects, bytes = bytes + excluded.bytes,
      failures = failures + excluded.failures, last_time = max(last_time, excluded.last_time),
      counted = max(counted, excluded.counted)`,
      row.day,
      row.namespace,
      row.objects,
      row.bytes,
      row.failures,
      row.last_time,
      counted,
    );
  }

  /** A successful write of `objects` objects, `bytes` in all; one that created nothing (a repeated batch) is no write. */
  wrote(namespace: string, objects: number, bytes: number, now: number): void {
    if (objects <= 0) return;
    this.add({ day: utcDay(now), namespace, objects, bytes, failures: 0, last_time: now }, 1);
    this.prune(now);
  }

  /** A write that did not go through. */
  failed(namespace: string, now: number): void {
    this.add({ day: utcDay(now), namespace, objects: 0, bytes: 0, failures: 1, last_time: 0 }, 1);
    this.prune(now);
  }

  /** The complete backups a plan listed in `namespace`: a day holds at least the files of its backups. */
  listed(namespace: string, copies: readonly ListedCopy[]): void {
    const days = new Map<string, ListedCopy>();
    for (const copy of copies) {
      const day = days.get(copy.day) ?? { day: copy.day, objects: 0, bytes: 0, time: 0 };
      days.set(copy.day, {
        day: copy.day,
        objects: day.objects + copy.objects,
        bytes: day.bytes + copy.bytes,
        time: Math.max(day.time, copy.time),
      });
    }
    for (const { day, objects, bytes, time } of days.values()) {
      this.sql.exec(
        `INSERT INTO write_days(day, namespace, objects, bytes, last_time) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(day, namespace) DO UPDATE SET objects = max(objects, excluded.objects),
        bytes = max(bytes, excluded.bytes), last_time = max(last_time, excluded.last_time)`,
        day,
        namespace,
        objects,
        bytes,
        time,
      );
    }
  }

  private prune(now: number): void {
    const day = utcDay(now);
    if (day === this.prunedDay) return;
    this.sql.exec('DELETE FROM write_days WHERE day < ?', utcDay(now - WRITE_DAYS_KEPT * DAY_MS));
    this.prunedDay = day;
  }

  /** The days since `first`, by day and namespace; `namespace` alone when given. */
  days(first: string, namespace?: string): WriteDay[] {
    const select = 'SELECT day, namespace, objects, bytes, failures, last_time FROM write_days WHERE day >= ?';
    return namespace === undefined
      ? this.sql.exec<WriteDay>(select + ' ORDER BY day, namespace', first).toArray()
      : this.sql.exec<WriteDay>(select + ' AND namespace = ? ORDER BY day', first, namespace).toArray();
  }

  /** The first day whose writes were counted as they came; null before the first. */
  firstCounted(): string | null {
    return (
      this.sql.exec<{ day: string | null }>('SELECT min(day) AS day FROM write_days WHERE counted = 1').one().day ??
      null
    );
  }
}
