/** SERVICE_TEST_TIME, which the module reads as it loads: here once for each value. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const RealDate = Date;
const DAY_MS = 24 * 60 * 60_000;

describe('the time that a run begins at', { concurrent: false }, () => {
  afterEach(() => {
    globalThis.Date = RealDate;
    vi.unstubAllEnvs();
  });

  async function ahead(time: string): Promise<number> {
    vi.stubEnv('SERVICE_TEST_TIME', time);
    vi.resetModules();
    return (await import('../src/time-of-day.ts')).AHEAD_MS;
  }

  it('is now, unless one is named', async () => {
    expect(await ahead('')).toBe(0);
    expect(Date).toBe(RealDate);
  });

  it.each([
    ['23:58', 0],
    ['00:00', 0],
    ['08:15+45d', 45],
    ['23:58+7d', 7],
  ])('is the next %s', async (time, days) => {
    const ms = await ahead(time);
    expect(Math.floor(ms / DAY_MS)).toBe(days);
    // The clock of the test itself moved: it shows the time that was asked for, or the minute after it.
    const shown = [0, 60_000].map((later) => new RealDate(Date.now() - later).toISOString().slice(11, 16));
    expect(shown).toContain(time.slice(0, 5));
    expect(new Date().getTime() - RealDate.now()).toBeGreaterThan(ms - 1000);
    expect(new Date(0).getTime()).toBe(0);
  });

  it.each(['24:00', '9:30', '12:00+45', '12:00+d', '+45d', 'noon'])('refuses %s', async (time) => {
    await expect(ahead(time)).rejects.toThrow('no time of the day in UTC');
  });
});
