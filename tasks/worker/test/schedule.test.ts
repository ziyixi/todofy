import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as taskDates from '@ziyixi/task-dates';
import type { Env } from '../src/env.ts';
import * as gtdModule from '../src/gtd.ts';
import { TaskJobs } from '../src/jobs.ts';
import { COLLECT_HOUR, RETRY_MS, runJobs } from '../src/schedule.ts';

vi.mock('@ziyixi/task-dates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ziyixi/task-dates')>();
  return {
    ...actual,
    zonedInstant: vi.fn(actual.zonedInstant),
  };
});

vi.mock('../src/gtd.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/gtd.ts')>();
  return {
    ...actual,
    collectDay: vi.fn(),
  };
});

function fakeEnv(counted: boolean, zone = 'America/Los_Angeles'): Env {
  const queries: string[] = [];
  const makeStmt = (sql: string) => ({
    bind: () => ({
      first: () => {
        queries.push(sql);
        return Promise.resolve(counted ? { 1: 1 } : null);
      },
    }),
  });
  return {
    TIME_ZONE: zone,
    queries,
    DB: {
      prepare: (sql: string) => makeStmt(sql),
    } as unknown as D1Database,
  } as unknown as Env;
}

beforeEach(() => {
  vi.restoreAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(gtdModule.collectDay).mockReset();
});

/** The jobs object (jobs.ts) without its buckets, over a storage of one map, its key-value face and one Alarm. */
function jobsObject(db: Partial<D1Database>, bindings: Pick<Env, 'BACKUPS' | 'BACKUP_COPIES'> = {}) {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
      delete: (key: string) => values.delete(key),
    },
    get: (key: string) => Promise.resolve(structuredClone(values.get(key))),
    put: (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
      return Promise.resolve();
    },
    getAlarm: () => Promise.resolve(alarm),
    setAlarm: (at: number) => {
      alarm = at;
      return Promise.resolve();
    },
    // The run ledger's tables (op-runs.ts), which these wakes never read.
    sql: { exec: () => undefined },
    transactionSync: <T>(closure: () => T) => closure(),
  };
  const env = { DB: db, TIME_ZONE: 'America/Los_Angeles', ...bindings } as unknown as Env;
  const jobs = new TaskJobs({ storage } as unknown as DurableObjectState, env);
  /** The runtime's delivery: an Alarm that fires is no longer set while its handler runs. */
  const fire = () => {
    alarm = null;
    return jobs.alarm();
  };
  return { jobs, fire, kv: storage.kv, alarm: () => alarm };
}
/** A D1 whose day-count read answers `counted`, or fails while `down` says so. */
function dayCountDb(state: { down: boolean; counted: boolean }): Partial<D1Database> {
  let lead = 0;
  return {
    prepare: (sql) => {
      if (sql.includes('reminder_settings'))
        return {
          bind: (_timed: number, minutes: number) => ({
            run: () => {
              if (state.down) return Promise.reject(new Error('synthetic D1 outage'));
              lead = minutes;
              return Promise.resolve();
            },
          }),
          first: () => Promise.resolve({ timed: 1, timed_lead_minutes: lead, daily_summary: 1, summary_hour: 9 }),
        } as unknown as D1PreparedStatement;
      return {
        bind: () => ({
          first: () =>
            state.down ? Promise.reject(new Error('synthetic D1 outage')) : Promise.resolve(state.counted ? {} : null),
        }),
      } as unknown as D1PreparedStatement;
    },
  };
}

test("a wake whose jobs fail still arms the next one; Home's status arms a lost Alarm and keeps a set one", async () => {
  vi.mocked(taskDates.zonedInstant).mockImplementation(
    (await vi.importActual<typeof import('@ziyixi/task-dates')>('@ziyixi/task-dates')).zonedInstant,
  );
  // Wednesday 07:00 PDT; the next day's counts are due Thursday 06:00 PDT.
  const now = Date.parse('2030-04-17T14:00:00Z');
  const tomorrow = Date.parse('2030-04-18T13:00:00Z');
  vi.useFakeTimers({ now, toFake: ['Date'] });
  const d1 = { down: true, counted: false };
  const { jobs, fire, alarm } = jobsObject(dayCountDb(d1));

  // A lost Alarm comes back at Home's next tick, due at once; a later tick keeps it and the first run's time.
  const first = await jobs.status();
  expect(first).toMatchObject({ since: now, report: { backup: null, verify: null }, mac_app: null });
  expect(alarm()).toBe(now);
  vi.setSystemTime(now + 60_000);
  expect((await jobs.status()).since).toBe(now);
  expect(alarm()).toBe(now);

  // D1 is down: the wake neither throws nor drops its Alarm, which comes back ten minutes on.
  vi.mocked(gtdModule.collectDay).mockReset().mockResolvedValue('2030-04-17');
  await expect(fire()).resolves.toBeUndefined();
  expect(alarm()).toBe(now + 60_000 + RETRY_MS);
  expect(gtdModule.collectDay).not.toHaveBeenCalled();

  // The retry counts the day once and sleeps until tomorrow; a repeated wake the same day counts nothing more.
  d1.down = false;
  vi.setSystemTime(now + 60_000 + RETRY_MS);
  await fire();
  expect(gtdModule.collectDay).toHaveBeenCalledOnce();
  expect(alarm()).toBe(tomorrow);
  d1.counted = true;
  await fire();
  expect(gtdModule.collectDay).toHaveBeenCalledOnce();
  expect(alarm()).toBe(tomorrow);
});

test('a reminder read failure still runs the backup step and schedules another wake', async () => {
  const now = Date.parse('2030-04-17T14:00:00Z');
  vi.useFakeTimers({ now, toFake: ['Date'] });
  const { jobs, fire, alarm, kv } = jobsObject(dayCountDb({ down: false, counted: true }));
  const read = kv.get;
  const step = vi.spyOn(jobs['backup'], 'step');
  vi.spyOn(kv, 'get').mockImplementation((key) => {
    if (key === 'reminders.devices') throw new Error('synthetic reminder read failure');
    return read(key);
  });
  await fire();
  expect(step).toHaveBeenCalledWith(now);
  expect(alarm()).toBe(now + RETRY_MS);
});

test('a configured second copy waits for the first backup', async () => {
  const { jobs } = jobsObject(dayCountDb({ down: false, counted: true }), {
    BACKUPS: {} as R2Bucket,
    BACKUP_COPIES: {} as NonNullable<Env['BACKUP_COPIES']>,
  });
  expect((await jobs.status()).report.copy).toMatchObject({ status: 'waiting' });
});

test('a wake migrates preferences without a device and keeps them for retry on a D1 failure', async () => {
  const now = Date.parse('2030-04-17T14:00:00Z');
  vi.useFakeTimers({ now, toFake: ['Date'] });
  const d1 = { down: true, counted: true };
  const { jobs, fire, kv, alarm } = jobsObject(dayCountDb(d1));
  kv.put('reminders.settings', { timedLeadMinutes: 15 });
  await expect(fire()).resolves.toBeUndefined();
  expect(alarm()).toBe(now + RETRY_MS);
  expect(kv.get('reminders.settings')).toEqual({ timedLeadMinutes: 15 });
  d1.down = false;
  vi.setSystemTime(now + RETRY_MS);
  await fire();
  expect(kv.get('reminders.settings')).toBeUndefined();
  expect((await jobs.reminderSettings()).timedLeadMinutes).toBe(15);
});

test('a change that wakes the object while a wake is still working keeps its earlier Alarm', async () => {
  vi.mocked(taskDates.zonedInstant).mockImplementation(
    (await vi.importActual<typeof import('@ziyixi/task-dates')>('@ziyixi/task-dates')).zonedInstant,
  );
  const now = Date.parse('2030-04-17T14:00:00Z');
  vi.useFakeTimers({ now, toFake: ['Date'] });
  const { jobs, fire, alarm } = jobsObject(dayCountDb({ down: false, counted: false }));
  vi.mocked(gtdModule.collectDay).mockImplementation(async () => {
    await jobs.updateReminderSettings({ timedLeadMinutes: 5 });
    return '2030-04-17';
  });
  await fire();
  expect(gtdModule.collectDay).toHaveBeenCalledOnce();
  expect(alarm()).toBe(now);
  expect((await jobs.reminderSettings()).timedLeadMinutes).toBe(5);
});

test('atLocal falls back to hour + 1 when a DST transition skips the target local hour', async () => {
  const realZonedInstant = await vi
    .importActual<typeof import('@ziyixi/task-dates')>('@ziyixi/task-dates')
    .then((m) => m.zonedInstant);
  const zonedSpy = vi.mocked(taskDates.zonedInstant).mockImplementation((wall: string, zone: string) => {
    if (wall === `2030-03-10T0${String(COLLECT_HOUR)}:00:00`) {
      throw new taskDates.TaskDateError('This local time does not exist in the selected timezone');
    }
    return realZonedInstant(wall, zone);
  });

  // 2030-03-10 at 05:00 local (before collect hour), not yet counted: atLocal('2030-03-10', 6, zone) catches and uses hour 7.
  const now = Date.parse(realZonedInstant('2030-03-10T05:00:00', 'America/Los_Angeles'));
  const next = await runJobs(fakeEnv(false), now);

  expect(zonedSpy).toHaveBeenCalledWith('2030-03-10T06:00:00', 'America/Los_Angeles');
  expect(zonedSpy).toHaveBeenCalledWith('2030-03-10T07:00:00', 'America/Los_Angeles');
  expect(next).toBe(Date.parse(realZonedInstant('2030-03-10T07:00:00', 'America/Los_Angeles')));
});

test('runJobs schedules RETRY_MS when collectDay fails, advances when it succeeds, and creates no weekly review', async () => {
  const realZonedInstant = await vi
    .importActual<typeof import('@ziyixi/task-dates')>('@ziyixi/task-dates')
    .then((m) => m.zonedInstant);
  vi.mocked(taskDates.zonedInstant).mockImplementation(realZonedInstant);

  // Sunday 2030-04-14 at 11:00 UTC: past 06:00, and past the 10:00 the retired weekly review used.
  const sundayNow = Date.parse('2030-04-14T11:00:00Z');

  // 1. collectDay throws -> collect scheduled at sundayNow + RETRY_MS
  vi.mocked(gtdModule.collectDay).mockRejectedValueOnce(new Error('collect failed'));
  const retryCollect = await runJobs(fakeEnv(false, 'UTC'), sundayNow);
  expect(retryCollect).toBe(sundayNow + RETRY_MS);

  // 2. collectDay succeeds -> next due is Monday 2030-04-15 at COLLECT_HOUR (06:00 UTC). The jobs read only the
  // day's row: no weekly_reviews query and no review task, Sunday or not.
  vi.mocked(gtdModule.collectDay).mockResolvedValueOnce('2030-04-14');
  const env = fakeEnv(false, 'UTC');
  const nextMondayCollect = await runJobs(env, sundayNow);
  expect(nextMondayCollect).toBe(Date.parse(`2030-04-15T${String(COLLECT_HOUR).padStart(2, '0')}:00:00Z`));
  expect((env as unknown as { queries: string[] }).queries.join('\n')).not.toContain('weekly_reviews');

  // 3. Already counted -> tomorrow's 06:00, without collecting again.
  vi.mocked(gtdModule.collectDay).mockClear();
  const counted = await runJobs(fakeEnv(true, 'UTC'), sundayNow);
  expect(counted).toBe(Date.parse('2030-04-15T06:00:00Z'));
  expect(gtdModule.collectDay).not.toHaveBeenCalled();
});
