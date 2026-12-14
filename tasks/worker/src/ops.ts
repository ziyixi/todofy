import { WorkerEntrypoint } from 'cloudflare:workers';
import { create } from '@ziyixi/proto/protobuf';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { GuardLevel, Health, OpsStatusSchema, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { toWire } from '@ziyixi/proto/wire-json';
import { backupOps } from './backup-runner.ts';
import { verifyOps } from './backup-verify.ts';
import { secondCopyOps } from './second-copy.ts';
import type { Env } from './env.ts';
import type { DayRow } from './gtd.ts';
import { JOBS_OBJECT, type JobsStatus, type TaskJobs } from './jobs.ts';
import { macAppOps } from './mac-app.ts';
import { OP_CATALOG_ERROR_CODES, OPS_CAPABILITIES, opsCall, parseRunId, parseRunOpInput } from './op-runs.ts';

const HOUR_MS = 3_600_000;
/** gtd_stale: no day counted for this long. */
export const GTD_STALE_MS = 48 * HOUR_MS;
/** Signals come critical first, then by code (ops-v1). */
const rank = (severity: Severity) => (severity === Severity.CRITICAL ? 0 : severity === Severity.WARNING ? 1 : 2);

interface Signal {
  code: string;
  severity: Severity;
  metrics: Record<string, number>;
}

/**
 * The newest GTD day's counters (the Inbox, overdue tasks, the last week's completions) and `gtd_stale` when no day
 * was counted for GTD_STALE_MS. Without a counted day, the stale time runs from the jobs object's first run (`since`).
 */
function gtdFacts(
  rows: DayRow[],
  since: number | undefined,
  now: number,
): { counters: Record<string, number>; signals: Signal[] } {
  const counters: Record<string, number> = {};
  const signals: Signal[] = [];
  const all = rows.find((row) => row.scope === 'all');
  const inbox = rows.find((row) => row.scope === 'inbox');
  if (inbox) Object.assign(counters, { inbox_open: inbox.open, inbox_oldest_days: inbox.oldest_days });
  if (all) counters.overdue = all.overdue;
  if (all?.completed_7d !== null && all?.completed_7d !== undefined) counters.completed_7d = all.completed_7d;
  const counted = all?.computed_at ?? since;
  if (counted !== undefined && now - counted > GTD_STALE_MS)
    signals.push({
      code: 'gtd_stale',
      severity: Severity.WARNING,
      metrics: { age_hours: Math.floor((now - counted) / HOUR_MS) },
    });
  return { counters, signals };
}

/**
 * Home's status: the change feed, and the newest GTD day's counts, from one D1 batch, and the daily backup's facts
 * and the Mac app's version against its update feed (mac-app.ts) from the jobs object. A quiet task list is healthy.
 * Reading it also arms the jobs object's Alarm when none is set (jobs.ts), the one write ops-v1 allows. With capability `op_catalog` it also answers ops.catalog.v1
 * (op-runs.ts): runOp and getOpRun, read strictly here and answered by the jobs object's run ledger; the operations
 * are backup_now (backup-runner.ts) and backup_verify (backup-verify.ts), whose last result the status reports.
 */
export class Ops extends WorkerEntrypoint<Env> implements wire.OpsService, catalog.OpCatalogService {
  async status(): Promise<wire.OpsStatus> {
    const now = Date.now();
    const base = {
      version: 'ops-v1',
      app: 'tasks',
      generatedAt: new Date(now).toISOString(),
      modes: { maintenance: false },
      guard: { level: GuardLevel.NORMAL },
      capabilities: [...OPS_CAPABILITIES],
      uiUrl: `https://${this.env.PUBLIC_HOST}/`,
    };
    try {
      const db = this.env.DB;
      const [jobs, [latest, days]] = await Promise.all([
        this.jobs(),
        db.batch([
          db.prepare('SELECT sequence FROM changes ORDER BY sequence DESC LIMIT 1'),
          db.prepare('SELECT * FROM gtd_days WHERE day=(SELECT max(day) FROM gtd_days)'),
        ]),
      ]);
      const counters: Record<string, number> = {
        database_ready: 1,
        change_sequence: (latest?.results[0] as { sequence: number } | undefined)?.sequence ?? 0,
      };
      const gtd = gtdFacts((days?.results ?? []) as unknown as DayRow[], jobs?.since, now);
      const backup = backupOps(jobs?.backup ?? null, now);
      const others = [
        gtd,
        backup,
        verifyOps(jobs?.verify ?? null),
        secondCopyOps(jobs?.second_copy ?? null, now),
        macAppOps(jobs?.mac_app ?? null, now),
      ];
      const signals: Signal[] = [];
      for (const facts of others) {
        Object.assign(counters, facts.counters);
        signals.push(...facts.signals);
      }
      signals.sort((a, b) => rank(a.severity) - rank(b.severity) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
      return toWire(
        OpsStatusSchema,
        create(OpsStatusSchema, {
          ...base,
          health: signals.some((signal) => signal.severity !== Severity.INFO) ? Health.DEGRADED : Health.OK,
          signals,
          counters,
          ...(backup.lastBackupAt ? { lastBackupAt: backup.lastBackupAt } : {}),
        }),
      );
    } catch {
      return toWire(
        OpsStatusSchema,
        create(OpsStatusSchema, {
          ...base,
          health: Health.DOWN,
          counters: {},
          signals: [{ code: 'status_unavailable', severity: Severity.CRITICAL }],
        }),
      );
    }
  }

  setGuard(): Promise<wire.GuardState> {
    return Promise.reject(new Error('invalid_input'));
  }

  /** ops.catalog.v1 runOp(input): the recorded run of input.run_id; rejects with ops-v1's ErrorCodes only. */
  runOp(input: catalog.RunOpInput): Promise<catalog.OpRun> {
    return opsCall(async () => {
      parseRunOpInput(input);
      return await this.jobsObject().runOp(input);
    });
  }

  /** ops.catalog.v1 getOpRun(runId): the run's current state; rejects with `not_found` when the object has none. */
  getOpRun(runId: string): Promise<catalog.OpRun> {
    return opsCall(async () => {
      const run = await this.jobsObject().getOpRun(parseRunId(runId));
      if (run === null) throw new Error('not_found');
      return run;
    }, OP_CATALOG_ERROR_CODES);
  }

  private jobsObject(): DurableObjectStub<TaskJobs> {
    return this.env.JOBS.get(this.env.JOBS.idFromName(JOBS_OBJECT));
  }

  /** The jobs object's status, which arms its Alarm; undefined when it does not answer (the status still does). */
  private async jobs(): Promise<JobsStatus | undefined> {
    try {
      return await this.jobsObject().status();
    } catch {
      return undefined;
    }
  }
}
