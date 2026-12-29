/**
 * The time of a run. `SERVICE_TEST_TIME=23:58` (UTC) runs a Worker's tests as if they had started then, and
 * `SERVICE_TEST_TIME=23:58+45d` as if 45 days later: the clocks of this process and of every Worker are ahead by as much.
 * Nothing else about a test changes, so one that fails at some times of the day, or once a date in it has passed, is found
 * on purpose (rule TEST-CLOCK), and not by a build that happens to run then.
 */
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Milliseconds until the clock next shows `time` (UTC, as 12:46). */
export function untilUtc(time: string): number {
  const [, hours, minutes] = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time) ?? [];
  if (hours === undefined) throw new Error(`no time of the day in UTC, as 23:58: ${time}`);
  const at = (Number(hours) * 60 + Number(minutes)) * MINUTE_MS;
  return (at - (Date.now() % DAY_MS) + DAY_MS) % DAY_MS;
}

/** Milliseconds until SERVICE_TEST_TIME: the time of the day, and days after its next one if it names any. */
function ahead(time: string): number {
  if (time === '') return 0;
  const [, clock = time, days = '0'] = /^([^+]+)(?:\+(\d{1,3})d)?$/u.exec(time) ?? [];
  return untilUtc(clock) + Number(days) * DAY_MS;
}

export const AHEAD_MS = ahead(process.env['SERVICE_TEST_TIME'] ?? '');

if (AHEAD_MS > 0) {
  const RealDate = Date;
  const now = (): number => RealDate.now() + AHEAD_MS;
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number | string | Date]) {
      if (args.length === 0) super(now());
      else super(...args);
    }

    static override now(): number {
      return now();
    }
  } as DateConstructor;
}
