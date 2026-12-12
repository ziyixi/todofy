import { WorkerEntrypoint } from 'cloudflare:workers';
import { create } from '@ziyixi/proto/protobuf';
import { Health, OpsStatusSchema, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { toWire } from '@ziyixi/proto/wire-json';
import { OP_CATALOG_ERROR_CODES, opsCall, withSecretFingerprints } from '@ziyixi/ops-kit';
import { backupOps, restoreDrillOps } from './backup.ts';
import { verifyOps } from './backup-verify.ts';
import { secondCopyOps } from './second-copy.ts';
import { STORE_OBJECT, type Env } from './env.ts';
import { guardOps, readGuardInput } from './guard.ts';
import { parseRunId, parseRunOpInput } from './op-runs.ts';
import type { SubscriptionStore } from './store.ts';

/** What the status names while the store answers it: ops-v1's guard (guard.ts) and ops.catalog.v1 operation runs (op-runs.ts). */
export const PERSONAL_MCP_CAPABILITIES = ['guard', 'op_catalog'] as const;
/** ops.catalog.v1's rejection codes and the wrapper that keeps a rejection to them (@ziyixi/ops-kit). */
export { OP_CATALOG_ERROR_CODES, opsCall };

type ConnectionStatus = Awaited<ReturnType<SubscriptionStore['status']>>;
/** Signals come critical first, then by code (ops-v1). */
const rank = (severity: Severity) => (severity === Severity.CRITICAL ? 0 : severity === Severity.WARNING ? 1 : 2);

type Item = { code: string; severity: Severity; metrics?: Record<string, number> };

/** The connection's counters: subscriptions, deliveries, work, and when a tool, a subscription, a source and a delivery last ran. */
function connectionCounters(status: ConnectionStatus, failed: number): Record<string, number> {
  const counters: Record<string, number> = {
    active_subscriptions: status.subscriptions,
    pending_deliveries: status.deliveries.pending ?? 0,
    accepted_deliveries: status.deliveries.accepted ?? 0,
    failed_deliveries: failed,
    open_work: status.work.open,
    waiting_work: status.work.waiting,
    unhandled_work_reports: status.work.pending_reports,
  };
  if (status.last_tool_at) counters.last_tool_at_ms = status.last_tool_at;
  if (status.last_subscription_at) counters.last_subscription_at_ms = status.last_subscription_at;
  const checked = status.sources.flatMap((source) => (source.checked_at === null ? [] : [source.checked_at]));
  if (checked.length) counters.last_source_check_at_ms = Math.max(...checked);
  if (status.last_delivery) {
    counters.last_event_at_ms = Date.parse(status.last_delivery.event_at);
    if (status.last_delivery.accepted_at) counters.last_delivery_at_ms = status.last_delivery.accepted_at;
  }
  return counters;
}

/** The connection's own signals: no status, failed deliveries, a rejected subscription and unavailable sources. */
function connectionSignals(status: ConnectionStatus | undefined, failed: number): Item[] {
  const signals: Item[] = !status
    ? [{ code: 'status_unavailable', severity: Severity.CRITICAL }]
    : failed > 0
      ? [{ code: 'delivery_failed', severity: Severity.WARNING, metrics: { count: failed } }]
      : [];
  if (status?.last_subscription_request?.phase === 'rejected')
    signals.push({
      code: 'subscription_rejected',
      severity: Severity.WARNING,
      metrics: { rpc_code: status.last_subscription_request.rpc_code ?? 0 },
    });
  const sourceErrors = status?.sources.filter((source) => source.error_code !== null).length ?? 0;
  if (sourceErrors)
    signals.push({ code: 'source_unavailable', severity: Severity.WARNING, metrics: { count: sourceErrors } });
  return signals;
}

/** The stored jobs' parts, in order: the backup, its verification, the second copy and the restore drill. */
function jobOps(status: ConnectionStatus | undefined, now: number) {
  const backup = backupOps(status?.backup ?? null, now);
  return {
    lastBackupAt: backup.lastBackupAt,
    parts: [
      backup,
      verifyOps(status?.verify ?? null),
      secondCopyOps(status?.second_copy ?? null, now),
      restoreDrillOps(status?.drill ?? null, now),
    ],
  };
}

/** A restore that has not finished refuses every request: the app is in maintenance until it is done. */
function inMaintenance(status: ConnectionStatus | undefined): boolean {
  return status?.restore !== undefined && status.restore !== null && status.restore.phase !== 'done';
}

export function buildOpsStatus(status?: ConnectionStatus, now = Date.now()): wire.OpsStatus {
  const failed = status?.deliveries.failed ?? 0;
  const counters: Record<string, number> = status ? connectionCounters(status, failed) : {};
  const signals = connectionSignals(status, failed);
  const jobs = jobOps(status, now);
  for (const part of jobs.parts) {
    Object.assign(counters, part.counters);
    signals.push(...part.signals);
  }
  const guard = guardOps(status?.guard ?? null, now);
  signals.push(...guard.signals);
  const maintenance = inMaintenance(status);
  if (maintenance) signals.push({ code: 'maintenance_mode', severity: Severity.CRITICAL });
  signals.sort((a, b) => rank(a.severity) - rank(b.severity) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  // An info signal (the guard's shed) leaves the app ok.
  const degraded = signals.some((signal) => signal.severity !== Severity.INFO);
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      version: 'ops-v1',
      app: 'personal-mcp',
      generatedAt: new Date(now).toISOString(),
      health: !status || maintenance ? Health.DOWN : degraded ? Health.DEGRADED : Health.OK,
      modes: { maintenance },
      guard: guard.guard,
      capabilities: status ? [...PERSONAL_MCP_CAPABILITIES] : [],
      counters,
      signals,
      ...(jobs.lastBackupAt ? { lastBackupAt: jobs.lastBackupAt } : {}),
    }),
  );
}

/**
 * The credentials app.toml marks for the owner's offline copy: status() reports their fingerprints, never a value
 * (generated by tools/service-catalog/catalog.py).
 */
// BEGIN service-catalog vault-credentials
// prettier-ignore
export const VAULT_CREDENTIALS = {
  app: 'personal-mcp',
  names: [
    'OPS_ACCESS_SERVICE_TOKENS',
  ],
} as const;
// END service-catalog vault-credentials

function store(env: Env): DurableObjectStub<SubscriptionStore> {
  return env.SUBSCRIPTIONS.get(env.SUBSCRIPTIONS.idFromName(STORE_OBJECT));
}

/**
 * Home reads this private binding; it does not trigger tool calls or source refreshes. Its methods are the generated
 * OpsService of ops_wire.ts and, with capability `op_catalog`, OpCatalogService of op_catalog_wire.ts
 * (proto/ops/catalog/v1; wire JSON in and out), whose runs SubscriptionStore keeps (op-runs.ts): an input is read
 * strictly here before the store is reached. setGuard (capability `guard`) spaces out the Alarm's source and Watch feed
 * checks while Home sheds (guard.ts).
 */
export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  async status(): Promise<wire.OpsStatus> {
    let status: wire.OpsStatus;
    try {
      status = await store(this.env).getOpsStatus();
    } catch {
      status = buildOpsStatus();
    }
    return await withSecretFingerprints(status, VAULT_CREDENTIALS, this.env);
  }

  setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
    return opsCall(async () => await store(this.env).setGuard(readGuardInput(input)));
  }

  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      return await store(this.env).runOp(input);
    });
  }

  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const run = await store(this.env).getOpRun(parseRunId(runId));
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }
}
