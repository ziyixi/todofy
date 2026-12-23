/** The one Alarm of a Durable Object whose work is done in steps, such as a daily backup's. */

/** A step that ended well lets the next one follow this long after it, and one that threw this long. */
const STEP_MS = 1000;
const STEP_RETRY_MS = 60_000;

/** `ctx.storage`, as far as the Alarm goes. */
interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/**
 * Whether an object that starts has to set its Alarm for `due`: it has none, or a later one. A release may add a job or
 * move its time, and the Alarm the former code left knows nothing of it.
 */
export async function alarmLate(storage: Pick<AlarmStorage, 'getAlarm'>, due: number): Promise<boolean> {
  const set = await storage.getAlarm();
  return set === null || set > due;
}

/** Takes `step` whenever `due` (epoch ms; Infinity while nothing is) says so. */
export function stepAlarm(
  storage: AlarmStorage,
  { due, step }: { readonly due: (now: number) => number; readonly step: (now: number) => Promise<void> },
) {
  /** Sets the Alarm for the next step, never before `earliest`; none when nothing is due. */
  async function arm(earliest = Date.now()): Promise<void> {
    const next = due(Date.now());
    await (next === Infinity ? storage.deleteAlarm() : storage.setAlarm(Math.max(next, earliest)));
  }
  return {
    arm: () => arm(),
    /** For an object that starts: its first Alarm, one that was lost, or one a former release set too late. */
    async start(): Promise<void> {
      if (await alarmLate(storage, due(Date.now()))) await arm();
    },
    /** The object's `alarm()`. */
    async run(): Promise<void> {
      let wait = STEP_MS;
      try {
        await step(Date.now());
      } catch (error) {
        // Something it needs did not answer where the step has no retry of its own.
        console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
        wait = STEP_RETRY_MS;
      }
      await arm(Date.now() + wait);
    },
  };
}
