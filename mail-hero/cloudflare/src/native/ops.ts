/** contracts/ops-v1 (proto/ops/v1/ops.proto): the named entrypoint `Ops` that the dashboard Worker reaches through a
 * service binding (`service = "mail-hero"`, `entrypoint = "Ops"`). No public route leads here: only a Worker deployed
 * in the same Cloudflare account can bind it. Its methods are the generated OpsService and CanaryProducerService of
 * ops_wire.ts and, with capability `op_catalog`, OpCatalogService of op_catalog_wire.ts (proto/ops/catalog/v1; wire
 * JSON in and out); the logic is in ops-core.ts and ops-catalog.ts, which read every argument strictly. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type { Env } from './types.ts';
import {
  canaryDelivery,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  opsGetOpRun,
  opsRunOp,
  opsSetGuard,
  opsStatus,
  startCanary,
} from './ops-core.ts';

export class Ops
  extends WorkerEntrypoint<Env>
  implements wire.OpsService, wire.CanaryProducerService, catalog.OpCatalogService
{
  status(): Promise<wire.OpsStatus> {
    return opsCall(() => opsStatus(this.env));
  }
  setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
    return opsCall(() => opsSetGuard(this.env, input));
  }
  startCanary(input: wire.StartCanaryInput): Promise<wire.StartCanaryResult> {
    return opsCall(() => startCanary(this.env, input));
  }
  canaryDelivery(eventId: string): Promise<wire.CanaryDelivery> {
    return opsCall(() => canaryDelivery(this.env, eventId));
  }
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(() => opsRunOp(this.env, input));
  }
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(() => opsGetOpRun(this.env, runId), OP_CATALOG_ERROR_CODES);
  }
}
