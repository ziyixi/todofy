import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  alarmLate,
  type Job,
  jobKey,
  newestSlot,
  nextSlot,
  type Progress,
  RETRY_MS,
  ScheduledJob,
  type Slot,
  stepAlarm,
} from '../src/index.ts';

const DAILY: Job = {
  id: 'daily-copy',
  schedule: '35 11 * * *',
  timeZone: 'Etc/UTC',
  catchUp: 'latest',
  timeoutMinutes: 30,
  giveUpHours: 12,
};
const MINUTE = 60_000;
const at = (time: string): number => Date.parse(time);
const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

/** A job in one Durable Object's storage: values are copied, as storage copies them. */
function world(declared: Job = DAILY) {
  const values = new Map<string, string>();
  const job = new ScheduledJob(declared, {
    get: (key) => JSON.parse(values.get(key) ?? 'null') as unknown,
    put: (key, value) => void values.set(key, JSON.stringify(value)),
  });
  return { job, slots: () => JSON.parse(values.get(jobKey(declared)) ?? '[]') as Slot[] };
}

const done = (counts = {}) => Promise.resolve<Progress>({ done: counts });
const refused = () => Promise.resolve<Progress>({ failed: 'storage_unavailable' });
const unwanted = () => Promise.reject(new Error('the job was not to run'));

interface Cases {
  clock: { name: string; schedule: string; time_zone: string; now: string; newest: string; next: string }[];
  looks: {
    name: string;
    catch_up: Job['catchUp'];
    give_up_hours: number;
    looks: { now: string; work: string; slots: [string, string, string, number][]; late: boolean }[];
  }[];
}
const CASES = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'go-jobkit', 'durable', 'testdata', 'slots.json'), 'utf8'),
) as Cases;

it.each([
  ['none is set', null, 5, true],
  ['the set one comes later', 9, 5, true],
  ['the set one comes in time', 5, 5, false],
  ['nothing is due', 9, Infinity, false],
])('tells an object that starts whether to set its Alarm: %s', async (_name, set, due, late) => {
  expect(await alarmLate({ getAlarm: () => Promise.resolve(set) }, due)).toBe(late);
});

it('keeps independent clocks for the same schedule in different time zones', () => {
  const start = at('2026-12-22T00:00:00Z');
  expect(nextSlot(DAILY, start)).toBe(at('2026-12-22T11:35:00Z'));
  expect(nextSlot({ ...DAILY, timeZone: 'America/Los_Angeles' }, start)).toBe(at('2026-12-22T19:35:00Z'));
});

describe('the Alarm of work done in steps', () => {
  /** An object whose next step is due at `due`, and what its Alarm is set to. */
  function object(due: number, step: () => Promise<void> = () => Promise.resolve()) {
    vi.useFakeTimers({ now: 1_000_000 });
    let set: number | null = null;
    const storage = {
      getAlarm: () => Promise.resolve(set),
      setAlarm: (time: number) => Promise.resolve(void (set = time)),
      deleteAlarm: () => Promise.resolve(void (set = null)),
    };
    return { alarm: stepAlarm(storage, { due: () => due, step }), set: () => set };
  }

  it('waits for what is due, takes what is overdue now, and sets none when nothing is', async () => {
    for (const [due, set] of [
      [5_000_000, 5_000_000],
      [1, 1_000_000],
      [Infinity, null],
    ] as const) {
      const { alarm, set: at } = object(due);
      await alarm.start();
      expect(at()).toBe(set);
    }
  });

  it('goes on a second after a step, and a minute after one that threw', async () => {
    const well = object(1);
    await well.alarm.run();
    expect(well.set()).toBe(1_001_000);
    const log = vi.spyOn(console, 'log').mockReturnValue();
    const ill = object(1, () => Promise.reject(new TypeError('a text that stays here')));
    await ill.alarm.run();
    expect(ill.set()).toBe(1_060_000);
    expect(log.mock.calls).toEqual([['{"alarm":{"error":"TypeError"}}']]);
  });
});

describe('the rules shared with the VPS', () => {
  it.each(CASES.clock)('reads $name', ({ schedule, time_zone, now, newest, next }) => {
    const job = { ...DAILY, schedule, timeZone: time_zone };
    expect(minute(newestSlot(job, at(now)) ?? 0)).toBe(newest);
    expect(minute(nextSlot(job, at(now)) ?? 0)).toBe(next);
  });

  it.each(CASES.looks)('$name', async ({ catch_up, give_up_hours, looks }) => {
    const { job, slots } = world({ ...DAILY, catchUp: catch_up, giveUpHours: give_up_hours });
    for (const { now, work, slots: wanted, late } of looks) {
      await job.look(at(now), () => {
        expect(work, now).not.toBe('unwanted');
        return work === 'done' ? done() : Promise.resolve({ failed: work });
      });
      expect(slots().map((slot) => [minute(slot.at), slot.state, slot.code, slot.tries])).toEqual(wanted);
      expect(job.report(at(now)).late, now).toBe(late);
    }
  });
});

describe('a look', () => {
  it('answers when to look again: the next slot, or an hour after a failed try', async () => {
    const { job } = world();
    expect(job.due()).toBe(0);
    const now = at('2026-12-22T11:36:00Z');
    expect(await job.look(now, refused)).toBe(now + RETRY_MS);
    // Looked at for another reason before that: the failed slot waits for its time.
    expect(await job.look(now + MINUTE, unwanted)).toBe(now + RETRY_MS);
    expect(await job.look(now + RETRY_MS, () => done())).toBe(at('2026-12-23T11:35:00Z'));
    expect(job.due()).toBe(at('2026-12-23T11:35:00Z'));
  });

  it('does a long job piece by piece as one try, and ends it at its limit', async () => {
    const { job, slots } = world();
    const now = at('2026-12-22T11:36:00Z');
    const on = (after: number) => () => Promise.resolve({ next: now + after });
    expect(await job.look(now, on(MINUTE))).toBe(now + MINUTE);
    expect(await job.look(now + 1000, unwanted)).toBe(now + MINUTE);
    // It never waits past its limit, where the next look ends the try.
    expect(await job.look(now + MINUTE, on(60 * MINUTE))).toBe(now + 30 * MINUTE);
    expect(await job.look(now + 30 * MINUTE, unwanted)).toBe(now + 30 * MINUTE + RETRY_MS);
    expect(slots().map(({ state, code, tries }) => [state, code, tries])).toEqual([['failed', 'job_timeout', 1]]);
  });

  it('lets a slot under way end before the newer one starts', async () => {
    const { job, slots } = world({ ...DAILY, schedule: '0 * * * *' });
    const first = at('2026-12-22T11:00:00Z');
    await job.look(first + 50 * MINUTE, () => Promise.resolve({ next: first + 61 * MINUTE }));
    expect(await job.look(first + 60 * MINUTE, unwanted)).toBe(first + 61 * MINUTE);
    expect(await job.look(first + 61 * MINUTE, () => done())).toBe(first + 61 * MINUTE);
    expect(slots().map(({ state }) => state)).toEqual(['done', 'owed']);
  });

  it('persists the attempt before the work and keeps a request made while it runs', async () => {
    const { job, slots } = world();
    const now = at('2026-12-22T11:35:00Z');
    let during: Slot[] = [];
    await job.look(now, () => {
      during = slots();
      job.owe(now + MINUTE);
      return done();
    });
    expect(during).toMatchObject([{ state: 'running', tries: 1, started: now, tried: now }]);
    expect(slots().map(({ at, state }) => [at, state])).toEqual([
      [now, 'done'],
      [now + MINUTE, 'owed'],
    ]);
  });

  it('replaces an expired running slot when a newer one is due', async () => {
    const { job, slots } = world({ ...DAILY, schedule: '35 * * * *' });
    const now = at('2026-12-22T11:35:00Z');
    await job.look(now, () => Promise.resolve({ next: now + MINUTE }));
    await job.look(now + 60 * MINUTE, () => done());
    expect(slots()).toMatchObject([{ state: 'missed', code: 'job_superseded' }, { state: 'done' }]);
  });

  it('lets one bad slot hold up no other when each is its own work', async () => {
    const { job, slots } = world({ ...DAILY, catchUp: 'each', giveUpHours: 100 });
    await job.look(at('2026-12-20T11:36:00Z'), () => done());
    const now = at('2026-12-22T11:36:00Z');
    expect(await job.look(now, refused)).toBe(now);
    expect(await job.look(now, () => done({ rows: 3 }))).toBe(now + RETRY_MS);
    expect(slots().map(({ state, counts }) => [state, counts])).toEqual([
      ['done', {}],
      ['failed', {}],
      ['done', { rows: 3 }],
    ]);
  });

  it('records an unexpected failure without its text', async () => {
    const { job, slots } = world();
    await job.look(at('2026-12-22T11:36:00Z'), () => Promise.reject(new Error('private')));
    expect(slots()[0]?.code).toBe('internal');
  });
});

it('runs once more on demand, once a minute at most', async () => {
  const { job, slots } = world();
  const now = at('2026-12-22T15:00:30Z');
  await job.look(now - 60 * MINUTE, () => done());
  job.owe(now);
  expect(job.owe(now + 1000)).toMatchObject({ at: now - 30_000, state: 'owed' });
  await job.look(now + 1000, () => done());
  expect(slots().map(({ state }) => state)).toEqual(['done', 'done']);
});

it('retains the newest 40 slots and reports the newest eight in reverse order', () => {
  const { job, slots } = world();
  const now = at('2026-12-22T11:35:00Z');
  const times = Array.from({ length: 43 }, (_, index) => now + index * MINUTE);
  for (const time of times) job.owe(time);
  expect(slots().map((slot) => slot.at)).toEqual(times.slice(-40));
  expect(job.report(now + 42 * MINUTE).recent_runs?.map((run) => run.create_time)).toEqual(
    times
      .slice(-8)
      .reverse()
      .map((time) => new Date(time).toISOString()),
  );
});

it('reports a failed try as running until it gives up, even with an earlier success', async () => {
  const { job } = world();
  const start = at('2026-12-22T11:35:00Z');
  const tomorrow = start + 24 * 60 * MINUTE;
  await job.look(start, () => done());
  await job.look(tomorrow, refused);
  expect(job.report(tomorrow).recent_runs?.[0]).toMatchObject({ state: 'running', error: { retryable: true } });
  const limit = tomorrow + 12 * 60 * MINUTE;
  await job.look(limit, unwanted);
  const report = job.report(limit);
  expect(report.late).toBe(true);
  expect(report.recent_runs?.[0]).toMatchObject({ state: 'failed', error: { retryable: false } });
});

it('reports the job as common.jobs.v1 tells it', async () => {
  const { job } = world();
  const now = at('2026-12-22T14:06:00Z');
  expect(job.report(now)).toEqual({
    name: 'jobs/daily-copy',
    next_run_time: '2026-12-23T11:35:00.000Z',
    expected_run_time: '2026-12-22T11:35:00.000Z',
    late: true, // it never started
    recent_runs: [],
  });
  await job.look(now, () => done({ rows: 3 }));
  expect(job.report(now)).toMatchObject({
    late: false,
    recent_runs: [
      {
        name: 'operations/daily-copy-20261222t1135',
        kind: 'daily-copy',
        state: 'succeeded',
        create_time: '2026-12-22T11:35:00.000Z',
        end_time: '2026-12-22T14:06:00.000Z',
        counters: { rows: 3 },
        attempt_count: 1,
      },
    ],
  });
});
