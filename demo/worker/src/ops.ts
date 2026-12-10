/**
 * Ops (contracts/ops-v1): Home's read-only view of demo through a service binding (`service = "demo"`,
 * `entrypoint = "Ops"`, Home's `DEMO`, which catalog.py writes), never a public route. status() checks the app's
 * own configuration (ops-status.ts builds the answer); it writes nothing. There is no guard: setGuard refuses, as for
 * the other unguarded apps.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type { Env } from './env.ts';
import { ownerAuthConfigured } from './http.ts';
import { appStatus, appUrl } from './ops-status.ts';

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService {
  async status(): Promise<wire.OpsStatus> {
    const access = await ownerAuthConfigured(this.env).catch(() => false);
    return appStatus({ access, uiUrl: appUrl(this.env.PUBLIC_HOST) }, Date.now());
  }

  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }
}
