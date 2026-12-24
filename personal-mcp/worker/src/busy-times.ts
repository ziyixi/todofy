/**
 * When the assistant works on this server (contracts/busy-times-v1): kept beside the backups for the release, which
 * stays clear of these times (config/deploy.toml `[[busy]]`, docs/ci-cd.md "Busy times"). They come from the registry, so
 * a changed task or fixed time moves the release's quiet minutes too, and nobody keeps a second list: every alarm the
 * assistant is to have (alarm-tools.ts), and each task's own time, at which it starts while the former alarms still
 * ring, or with an assistant whose scheduler holds every task by itself. The object says when, never what. An alarm that
 * only looks for missed runs is left out: it is none of the times the owner set, and nearly always finds nothing.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import { alarms } from './alarm-tools.ts';
import { type Alarm, alarmsFor } from './alarms.ts';
import { parseSchedule } from './cron.ts';
import { cronOf } from './schedules.ts';
import type { AssistantRecordStores } from './schedule-tools.ts';

export const BUSY_TIMES_FORMAT = 'busy-times-v1';
/** In the backups' bucket, outside their prefix. */
export const BUSY_TIMES_KEY = 'busy-times.json';
const HOUR_MS = 60 * 60_000;
/** An unchanged list is written again after this long, so that its age tells whether it is kept up. */
const REFRESH_MS = 12 * HOUR_MS;

/** How long one look at the bucket, or one write, may take: the object's Alarm, and every delivery, waits for it. */
const BUCKET_WAIT_MS = 3_000;
/** How soon the Alarm tries again after a failure. */
export const BUSY_TIMES_RETRY_MS = 60_000;

/** A clock time on some days, or one instant. */
export type BusyTime = { time: string; time_zone: string; days: 'daily' | string[] } | { at: string };
interface BusyTimes {
  format: typeof BUSY_TIMES_FORMAT;
  written_at: string;
  times: BusyTime[];
}

/** Whether `busy` came once, at most an hour ago: its alarm is no longer set, but the assistant may still be at work. */
function justRung(busy: BusyTime, now: number): boolean {
  const at = 'at' in busy ? Date.parse(busy.at) : Number.NaN;
  return at <= now && now - at < HOUR_MS;
}

/** When the enabled tasks themselves are due. */
function ownTimes(stores: AssistantRecordStores, now: number): BusyTime[] {
  return stores.schedules.enabledTasks(now).flatMap((row): BusyTime[] => {
    if (row.once_at !== null) return [{ at: new Date(row.once_at).toISOString() }];
    const schedule = parseSchedule(cronOf(row));
    return schedule === null ? [] : alarmsFor([{ task: row.task, schedule }]).map(clockTime);
  });
}

const clockTime = ({ time, time_zone, days }: Alarm): BusyTime => ({ time, time_zone, days });

/** The times from `now` on, and those of the list `before` that have just been. */
export function busyTimes(stores: AssistantRecordStores, now: number, before: readonly BusyTime[]): BusyTime[] {
  const rings = alarms(stores, now)
    .alarms.filter((alarm) => !alarm.make_up)
    .map((alarm) => ('at' in alarm ? { at: alarm.at } : clockTime(alarm)));
  const all = [...before.filter((busy) => justRung(busy, now)), ...rings, ...ownTimes(stores, now)];
  const entries = new Map(all.map((busy) => [JSON.stringify(busy), busy]));
  return [...entries].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, busy]) => busy);
}

/** The list as it was last written; null when there is none, or something else. */
async function written(bucket: R2Bucket): Promise<BusyTimes | null> {
  const stored = await bucket.get(BUSY_TIMES_KEY);
  const list = await stored?.json<Partial<BusyTimes>>().catch(() => null);
  return Array.isArray(list?.times) ? (list as BusyTimes) : null;
}

/**
 * Writes the list when it changed or has not been written for a while; false when that failed. Only the store's Alarm
 * calls this (store.ts), one at a time and a second after a tool changed something: two writes at once could land in the
 * wrong order, and no tool's answer waits for R2.
 */
export async function publishBusyTimes(
  bucket: R2Bucket | undefined,
  stores: AssistantRecordStores,
  now: number,
): Promise<boolean> {
  if (bucket === undefined) return true;
  try {
    const before = await within('R2', BUCKET_WAIT_MS, written(bucket));
    const times = busyTimes(stores, now, before?.times ?? []);
    const fresh = before !== null && now - Date.parse(before.written_at) < REFRESH_MS;
    if (fresh && JSON.stringify(times) === JSON.stringify(before.times)) return true;
    const list: BusyTimes = { format: BUSY_TIMES_FORMAT, written_at: new Date(now).toISOString(), times };
    const options = { httpMetadata: { contentType: 'application/json' } };
    await within('R2', BUCKET_WAIT_MS, bucket.put(BUSY_TIMES_KEY, JSON.stringify(list), options));
    return true;
  } catch {
    // Once the object is days old, the daily reconcile fails (tools/cloud-release/busy_times.py).
    console.warn('busy_times_not_written');
    return false;
  }
}
