/**
 * Ops (contracts/ops-v1): Home's view of Model Router through its service binding, never a public route: today's request
 * counts, RouterEngine's backup and restore drill facts and pause_background_callers' pause; no guard. With capability `op_catalog` the
 * same entrypoint answers ops.catalog.v1 (proto/ops/catalog/v1; wire JSON in and out): runOp and getOpRun, read strictly
 * here and answered by RouterEngine's run ledger (ops-catalog.ts), which runs backup_now and pause_background_callers.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { create } from '@ziyixi/proto/protobuf';
import { toWire } from '@ziyixi/proto/wire-json';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { OpsStatusSchema, GuardStateSchema, GuardLevel, Health, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { drillReport } from './backup.ts';
import { BATCH_STUCK_MS, DAY, Store } from './store.ts';
import type { RouterEngine } from './engine.ts';
import { MODEL_ROUTER_CAPABILITIES, OP_CATALOG_ERROR_CODES, opsCall, parseRunId, parseRunOpInput } from './ops-catalog.ts';
import type { Env } from './types.ts';

function engine(env: Env): DurableObjectStub<RouterEngine> {
  return env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<RouterEngine>;
}

export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  async status(): Promise<wire.OpsStatus> {
    const now = Date.now();
    const row = await this.env.DB.prepare(
      "SELECT count(*) AS requests, sum(state = 'succeeded') AS succeeded, sum(state IN ('failed','cancelled','interrupted')) AS failed FROM requests WHERE started_ms >= ?",
    )
      .bind(Math.floor(now / DAY) * DAY)
      .first<{ requests: number; succeeded: number; failed: number }>();
    // Two days keep a stuck call visible past UTC midnight until the daily sweep marks it interrupted. A batch turn may
    // run for its context's lifetime (store.ts BATCH_STUCK_MS).
    const stuck = await this.env.DB.prepare(
      `SELECT count(*) AS stale FROM requests WHERE state = 'running' AND started_ms >= ? AND started_ms < ?
        AND (json_extract(generation_json,'$.batch') IS NOT 1 OR started_ms < ?)`,
    )
      .bind(now - 2 * DAY, now - 15 * 60000, now - BATCH_STUCK_MS)
      .first<{ stale: number }>();
    const backup = await engine(this.env).backupStatus();
    const drill = drillReport(await engine(this.env).drillStatus(), now);
    // Router's own Anthropic estimate for the UTC month (design.md "Anthropic estimate"); a failed read leaves it out.
    const estimate = await new Store(this.env).monthlyCost('anthropic', now).catch(() => null);
    const pause = await engine(this.env).callerPause();
    const backupAge = Math.floor((now - (backup.completedMs || backup.startedMs)) / 1000);
    const backupStale = backupAge > 26 * 3600;
    const signals = [];
    if (stuck?.stale) signals.push({ code: 'model_execution_unknown', severity: Severity.WARNING, metrics: { count: stuck.stale } });
    if (backupStale) signals.push({ code: 'backup_stale', severity: Severity.WARNING, metrics: { age_hours: Math.floor(backupAge / 3600) } });
    // The monthly restore drill (docs/backup.md 恢复演练): a fault it found, or no pass for 35 days.
    if (drill.failed) signals.push({ code: 'restore_drill_failed', severity: Severity.WARNING, metrics: {} });
    if (drill.stale) signals.push({ code: 'restore_drill_stale', severity: Severity.WARNING, metrics: {} });
    // pause_background_callers (ops-catalog.ts; contracts/ops-v1 IMPLEMENTATION.md §1): seconds left, since it began.
    if (pause) {
      signals.push({ code: 'op_paused', severity: Severity.INFO, metrics: { seconds_left: Math.ceil((pause.until - now) / 1000) }, since: new Date(pause.since).toISOString() });
    }
    return toWire(
      OpsStatusSchema,
      create(OpsStatusSchema, {
        version: 'ops-v1',
        app: 'model-router',
        generatedAt: new Date(now).toISOString(),
        uiUrl: `https://${this.env.PUBLIC_HOST}/`,
        // An info signal (the pause) never degrades.
        health: signals.some((signal) => signal.severity !== Severity.INFO) ? Health.DEGRADED : Health.OK,
        capabilities: [...MODEL_ROUTER_CAPABILITIES],
        ...(backup.completedMs ? { lastBackupAt: new Date(backup.completedMs).toISOString() } : {}),
        modes: { maintenance: this.env.MAINTENANCE_MODE === 'true' },
        guard: { level: GuardLevel.NORMAL },
        counters: {
          requests_today: row?.requests ?? 0,
          succeeded_today: row?.succeeded ?? 0,
          failed_today: row?.failed ?? 0,
          interrupted: stuck?.stale ?? 0,
          ...(backup.completedMs ? { backup_age_seconds: backupAge } : {}),
          ...(drill.passedAgeHours === null ? {} : { restore_drill_age_hours: drill.passedAgeHours }),
          ...(estimate === null ? {} : { anthropic_estimated_month_usd: Math.round(estimate / 10_000) / 100 }),
        },
        signals,
      }),
    );
  }
  setGuard(input: wire.SetGuardInput): Promise<wire.GuardState> {
    if (input.level !== 'normal') throw new Error('invalid_input');
    return Promise.resolve(toWire(GuardStateSchema, create(GuardStateSchema, { level: GuardLevel.NORMAL })));
  }
  /** runOp(input): read strictly before the object is reached; no D1 statement, only RouterEngine's own storage. */
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      return await engine(this.env).runOp(input);
    });
  }
  /** getOpRun(runId): RouterEngine's ledger only; `not_found` for a run this app has none of. */
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const run = await engine(this.env).getOpRun(parseRunId(runId));
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }
}
