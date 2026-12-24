/**
 * When the assistant works on this server (contracts/busy-times-v1): the times its alarms ring at, kept beside the
 * backups for the release, which stays clear of them (config/deploy.toml `[[busy]]`, docs/ci-cd.md "Busy times"). They
 * are the registry's own alarms (alarm-tools.ts), so a changed task or slot moves the release's quiet minutes too, and
 * nobody keeps a second list. The object says when, never what. An alarm that only looks for missed runs is left out: it
 * is none of the times the owner set, and nearly always finds nothing.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import { alarms } from './alarm-tools.ts';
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

/** The times from `now` on, and those of the list `before` that have just been. */
export function busyTimes(stores: AssistantRecordStores, now: number, before: readonly BusyTime[]): BusyTime[] {
  const found = alarms(stores, now);
  // A task without a channel has its alarm only in the list for a single conversation.
  const homeless = new Set(found.tasks_without_channel);
  const apart = found.alarms_one_chat.filter(({ tasks }) => tasks.some((task) => homeless.has(task)));
  const set = [...found.alarms, ...apart]
    .filter((alarm) => !alarm.make_up)
    .map((alarm): BusyTime => {
      if ('at' in alarm) return { at: alarm.at };
      return { time: alarm.time, time_zone: alarm.time_zone, days: alarm.days };
    });
  const entries = new Map(
    [...before.filter((busy) => justRung(busy, now)), ...set].map((busy) => [JSON.stringify(busy), busy]),
  );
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
