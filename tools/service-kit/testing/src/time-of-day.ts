/**
 * The time of the day of a run. `SERVICE_TEST_TIME=23:58` (UTC) runs a Worker's tests as if they had started then: the
 * clocks of this process and of every Worker are ahead by as much. Nothing else about a test changes, so one that fails
 * at some times of the day only is found on purpose, and not by a build that happens to run then.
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

const time = process.env['SERVICE_TEST_TIME'] ?? '';
export const AHEAD_MS = time === '' ? 0 : untilUtc(time);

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
