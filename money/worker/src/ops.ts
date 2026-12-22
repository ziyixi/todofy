/**
 * Ops (contracts/ops-v1): Home's read-only view of money through a service binding (`service = "money"`,
 * `entrypoint = "Ops"`, Home's `MONEY`, which catalog.py writes), never a public route. status() checks the app's
 * own configuration, the feed's age and the backup (ops-status.ts builds the answer); it writes nothing. No guard:
 * setGuard refuses, as for the other unguarded apps.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { ownerAuthConfigured } from './auth.ts';
import { MONEY_OBJECT, type Env } from './env.ts';
import { appStatus } from './ops-status.ts';
import type { StateReport } from './state.ts';

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService {
  async status(): Promise<wire.OpsStatus> {
    let report: StateReport;
    try {
      report = await this.env.MONEY.get(this.env.MONEY.idFromName(MONEY_OBJECT)).report();
    } catch {
      throw new Error('unavailable');
    }
    const access = await ownerAuthConfigured(this.env).catch(() => false);
    return appStatus({ access, ...report, host: this.env.PUBLIC_HOST || null }, Date.now());
  }

  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }
}
