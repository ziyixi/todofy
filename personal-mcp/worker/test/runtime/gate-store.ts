/**
 * The deployed Worker (src/index.ts) whose store can let a source interval pass at once, for gate.test.ts: the test
 * reads when the production Alarm is due, then moves the sources' last checks and the Alarm back by that long, and the
 * Alarm itself runs as deployed.
 */
import { SubscriptionStore as DeployedStore } from '../../src/store.ts';

export * from '../../src/index.ts';
export { default } from '../../src/index.ts';

export class SubscriptionStore extends DeployedStore {
  /** Answers how long after the oldest source check the Alarm is due, and lets that time pass. */
  async passSourceInterval(): Promise<number> {
    const { sql } = this.ctx.storage;
    const { oldest } = sql.exec<{ oldest: number }>('SELECT min(checked_at) AS oldest FROM event_sources').one();
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) throw new Error('No Alarm for the sources');
    sql.exec('UPDATE event_sources SET checked_at=checked_at-?', alarm - oldest);
    await this.ctx.storage.setAlarm(Date.now());
    return alarm - oldest;
  }
}
