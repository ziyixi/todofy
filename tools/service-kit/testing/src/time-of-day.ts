/** The clock of a run at another time of the day (../vitest-config.mjs): this process's is ahead, as every Worker's is. */
export const AHEAD_MS = Number(process.env['SERVICE_TEST_AHEAD_MS'] ?? 0);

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
