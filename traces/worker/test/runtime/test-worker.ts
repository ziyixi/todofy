/**
 * The Worker as it ships, with a clock the test sets and three more calls on its object: `at` moves the clock,
 * `settle` runs every step of the Alarm that is due by then, and `loseEverything` leaves the object as a new account's
 * would be. The clock starts far ahead, so no Alarm ever fires by itself.
 */
import { TracesState as ShippedState } from '../../src/state.ts';
import { LIVE_TABLES } from '../../src/store.ts';

export { TracesApi } from '../../src/service.ts';
export { Ops } from '../../src/ops.ts';
export { default } from '../../src/index.ts';

let clock = Date.parse('2090-03-01T12:00:00Z');
Date.now = () => clock;

const MAX_STEPS = 200;

export class TracesState extends ShippedState {
  at(time: string): void {
    clock = Date.parse(time);
  }

  /** Simulate one failed Storage read while handling a delivered Alarm. */
  async retryDelay(): Promise<number | null> {
    const { storage } = this.ctx;
    await storage.deleteAlarm();
    Object.defineProperty(storage.kv, 'get', {
      configurable: true,
      value() {
        Reflect.deleteProperty(storage.kv, 'get');
        throw new Error('synthetic read failure');
      },
    });
    await this.alarm();
    const retry = await storage.getAlarm();
    return retry === null ? null : retry - clock;
  }

  async settle(): Promise<number> {
    for (let step = 0; step < MAX_STEPS; step++) {
      const due = await this.ctx.storage.getAlarm();
      if (due === null || due > clock) return step;
      await this.alarm();
      // The next step is due a second later at the earliest.
      clock += 1000;
    }
    throw new Error('never settles');
  }

  async loseEverything(): Promise<void> {
    for (const [key] of this.ctx.storage.kv.list()) if (key !== 'schema_version') this.ctx.storage.kv.delete(key);
    for (const table of [...LIVE_TABLES, 'days', 'archive', 'totals'])
      this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    await this.ctx.storage.setAlarm(clock);
  }
}
