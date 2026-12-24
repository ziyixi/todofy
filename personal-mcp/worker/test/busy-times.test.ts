import { afterEach, expect, it, vi } from 'vitest';
import published from '../../../contracts/busy-times-v1/fixtures/busy-times.json';
import { BUSY_TIMES_KEY, busyTimes, publishBusyTimes } from '../src/busy-times.ts';
import { createTestRecords } from './records.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A Tuesday, 07:00 in the tasks' zone. */
const START = Date.parse('2026-12-22T15:00:00Z');
const ZONE = 'America/Los_Angeles';
const at = (time: string, days: 'daily' | string[] = 'daily') => ({ time, time_zone: ZONE, days });
const REMINDER = { at: '2026-12-24T23:00:00.000Z' };

function records() {
  const stores = createTestRecords();
  const set = (
    task: string,
    change: { channel?: string; cron?: string; at?: number; enabled?: boolean },
    now = START,
  ) => {
    const zoned = change.cron === undefined ? {} : { cron: `CRON_TZ=${ZONE} ${change.cron}` };
    stores.schedules.set({ task, name: `Synthetic ${task}`, ...change, ...zoned }, 'claude', now);
  };
  set('morning', { channel: 'main', cron: '30 7 * * *' });
  set('money', { channel: 'finance', cron: '30 7 * * *' });
  set('round', { channel: 'ops', cron: '33 10,21 * * *' });
  set('week', { channel: 'main', cron: '52 19 * * 0' });
  set('told', { channel: 'main', at: Date.parse(REMINDER.at) });
  return { stores, set };
}

/** A bucket with one object, and how often it was written. */
function bucket() {
  let body: string | undefined;
  const put = vi.fn((_key: string, value: string) => {
    body = value;
    return Promise.resolve();
  });
  const get = vi.fn((key: string) => {
    const text = key === BUSY_TIMES_KEY ? body : undefined;
    return Promise.resolve(
      text === undefined ? null : { json: () => Promise.resolve().then((): unknown => JSON.parse(text)) },
    );
  });
  return {
    get,
    put,
    r2: { get, put } as unknown as R2Bucket,
    text: () => body,
    write: (value: string) => (body = value),
    times: () => (JSON.parse(body ?? '{}') as { times?: unknown }).times,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('writes the object the release reads: the set times, and nothing of what is done then', async () => {
  const { stores } = records();
  const { r2, text } = bucket();
  await publishBusyTimes(r2, stores, START);
  // The release's own test reads the same fixture (tools/cloud-release/tests/test_busy_times.py).
  expect(text()).toBe(JSON.stringify(published));
  expect(text()).not.toMatch(/Synthetic|main|finance|morning/);
});

it('leaves out the alarms that only look for missed runs, and stopped tasks', () => {
  const { stores, set } = records();
  // The weekly task alone in its channel has an alarm for a missed run, which the owner never set.
  set('alone', { channel: 'work', cron: '0 13 * * 5' });
  expect(busyTimes(stores, START, [])).toContainEqual(at('13:00', ['Fri']));
  expect(busyTimes(stores, START, [])).toHaveLength(published.times.length + 1);
  set('alone', { enabled: false });
  expect(busyTimes(stores, START, [])).toEqual(published.times);
});

it('has the time of a task that no channel is named for, and no time that is none of a task', () => {
  const { stores, set } = records();
  set('loose', { cron: '15 14 * * *' });
  expect(busyTimes(stores, START, [])).toContainEqual(at('14:15'));
  // Two channels a few minutes apart: with a single conversation one alarm would do for both, but there are two.
  set('late', { channel: 'finance', cron: '57 19 * * 3' });
  expect(busyTimes(stores, START, [])).toEqual(
    expect.arrayContaining([at('19:52', ['Sun']), at('19:57', ['Wed'])]) as unknown,
  );
});

it('follows a change at once, and is written again only when it changed or half a day passed', async () => {
  const { stores, set } = records();
  const { r2, put, times } = bucket();
  await publishBusyTimes(r2, stores, START);
  await publishBusyTimes(r2, stores, START + 11 * HOUR);
  expect(put).toHaveBeenCalledTimes(1);
  set('morning', { cron: '0 9 * * *' }, START + 11 * HOUR);
  await publishBusyTimes(r2, stores, START + 11 * HOUR);
  expect(put).toHaveBeenCalledTimes(2);
  expect(times()).toContainEqual(at('09:00'));
  await publishBusyTimes(r2, stores, START + 23 * HOUR);
  expect(put).toHaveBeenCalledTimes(3);
});

it('keeps a reminder for an hour after it rang, while the assistant may still tell it', async () => {
  const { stores } = records();
  const { r2, times } = bucket();
  const rung = Date.parse(REMINDER.at);
  await publishBusyTimes(r2, stores, START);
  for (const now of [rung, rung + 5 * MINUTE, rung + 59 * MINUTE]) {
    await publishBusyTimes(r2, stores, now);
    expect(times()).toContainEqual(REMINDER);
  }
  await publishBusyTimes(r2, stores, rung + HOUR);
  expect(times()).not.toContainEqual(REMINDER);
});

it('stops no call when the bucket is missing, fails or holds something else', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { stores } = records();
  await publishBusyTimes(undefined, stores, START);
  expect(warn).not.toHaveBeenCalled();
  const broken = bucket();
  broken.put.mockRejectedValueOnce(new Error('Synthetic R2 failure with private words'));
  await publishBusyTimes(broken.r2, stores, START);
  expect(warn.mock.calls).toEqual([['busy_times_not_written']]);
  await publishBusyTimes(broken.r2, stores, START);
  expect(broken.times()).toEqual(published.times);
  for (const other of ['{}', 'null', '{"times":1}', 'not JSON']) {
    broken.write(other);
    await publishBusyTimes(broken.r2, stores, START);
    expect(broken.times()).toEqual(published.times);
  }
});

it('waits only seconds for a bucket that never answers', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const silent = () => new Promise<never>(() => undefined);
  const { stores } = records();
  const read = bucket();
  read.get.mockImplementation(silent);
  const write = bucket();
  write.put.mockImplementation(silent);
  const both = Promise.all([publishBusyTimes(read.r2, stores, START), publishBusyTimes(write.r2, stores, START)]);
  await vi.advanceTimersByTimeAsync(3_000);
  await both;
  expect(read.put).not.toHaveBeenCalled();
  expect(write.put).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(2);
});
