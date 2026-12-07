import { beforeEach, expect, test, vi } from 'vitest';
import * as taskDates from '@ziyixi/task-dates';
import type { Env } from '../src/env.ts';
import * as gtdModule from '../src/gtd.ts';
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
  expect(nextMondayCollect).toBe(
    Date.parse(`2030-04-15T${String(COLLECT_HOUR).padStart(2, '0')}:00:00Z`),
  );
  expect((env as unknown as { queries: string[] }).queries.join('\n')).not.toContain('weekly_reviews');

  // 3. Already counted -> tomorrow's 06:00, without collecting again.
  vi.mocked(gtdModule.collectDay).mockClear();
  const counted = await runJobs(fakeEnv(true, 'UTC'), sundayNow);
  expect(counted).toBe(Date.parse('2030-04-15T06:00:00Z'));
  expect(gtdModule.collectDay).not.toHaveBeenCalled();
});
