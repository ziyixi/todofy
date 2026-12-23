/**
 * The ops-v1 surface inside TodofyCore (contracts/ops-v1; core/ops.ts has the rules).
 */
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { within } from '@ziyixi/worker-kit/dependency';
import { DAY } from '../core/backoff.ts';
import { MAX_CARRYOVER_DAYS } from '../core/carryover.ts';
import * as core from '../core/ops.ts';
import * as mailboxSql from '../core/sql/mailbox.ts';
import * as views from '../core/sql/views.ts';
import { ATTENTION_AGE_SECONDS } from '../core/vocab.ts';
import { flag, sourceId, variable, type Env } from '../env.ts';
import type { LedgerBackup } from './backup.ts';
import { getEvent } from './ledger.ts';
import { asStr, optStr } from './util.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS ops_guard (id INTEGER PRIMARY KEY CHECK (id = 1), level TEXT NOT NULL, reason TEXT, until INTEGER, set_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS ops_job_runs (job TEXT PRIMARY KEY, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ops_pause (op TEXT PRIMARY KEY, run_id TEXT NOT NULL, until INTEGER NOT NULL, since INTEGER NOT NULL) WITHOUT ROWID',
] as const;

export const STATUS_STATEMENTS = 5;
/** Home waits 10 s for a status: a silent D1 is told in time, as a failing one is. */
const STATUS_D1_MS = 5000;

export function readPause(store: SqlStorage, nowMs: number): readonly [number, number] | null {
  const rows = store.exec("SELECT until, since FROM ops_pause WHERE op = 'pause_processing'").toArray();
  const first = rows[0];
  if (first === undefined) return null;
  const until = Math.trunc(Number(first['until']));
  if (until <= nowMs) return null;
  return [until, Math.trunc(Number(first['since']))];
}

export function switches(env: Env, store?: SqlStorage, nowMs?: number): core.Switches {
  const held = store !== undefined && nowMs !== undefined && readPause(store, nowMs) !== null;
  return {
    maintenance: flag(env, 'MAINTENANCE_MODE'),
    processingPaused: flag(env, 'PROCESSING_PAUSED'),
    opPaused: held,
  };
}

export function setPause(store: SqlStorage, runId: string, untilMs: number, nowMs: number): Record<string, number> {
  const current = readPause(store, nowMs);
  if (untilMs > nowMs) {
    store.exec(
      "INSERT OR REPLACE INTO ops_pause (op, run_id, until, since) VALUES ('pause_processing', ?, ?, ?)",
      runId,
      untilMs,
      current === null ? nowMs : current[1],
    );
    return {};
  }
  store.exec("DELETE FROM ops_pause WHERE op = 'pause_processing'");
  return { ended: current === null ? 0 : 1 };
}

export function readGuard(store: SqlStorage): core.Guard {
  const rows = store.exec('SELECT level, reason, until, set_at FROM ops_guard WHERE id = 1').toArray();
  const row = rows[0];
  if (row === undefined) return core.NORMAL_GUARD;
  return {
    level: asStr(row['level']),
    reason: optStr(row['reason']),
    untilMs: row['until'] === null || row['until'] === undefined ? null : Math.trunc(Number(row['until'])),
    setMs: row['set_at'] === null || row['set_at'] === undefined ? null : Math.trunc(Number(row['set_at'])),
  };
}

export function setGuard(
  store: SqlStorage,
  wanted: core.GuardInput,
  nowMs: number,
): readonly [opsWire.GuardState, boolean] {
  const current = readGuard(store);
  const wasShed = core.isShed(current, nowMs);
  if (wanted.level === 'normal') {
    store.exec('DELETE FROM ops_guard WHERE id = 1');
    return [core.guardState(core.NORMAL_GUARD, nowMs), wasShed];
  }
  if (wasShed && current.reason === wanted.reason && current.untilMs === wanted.untilMs) {
    return [core.guardState(current, nowMs), false];
  }
  store.exec(
    "INSERT INTO ops_guard (id, level, reason, until, set_at) VALUES (1, 'shed', ?, ?, ?)" +
      ' ON CONFLICT (id) DO UPDATE SET level = excluded.level, reason = excluded.reason,' +
      ' until = excluded.until, set_at = excluded.set_at',
    wanted.reason,
    wanted.untilMs,
    nowMs,
  );
  return [core.guardState(readGuard(store), nowMs), wasShed];
}

export function lastJobRun(store: SqlStorage, job: core.Job): number | null {
  const rows = store.exec('SELECT at FROM ops_job_runs WHERE job = ?', job).toArray();
  return rows[0] === undefined ? null : Math.trunc(Number(rows[0]['at']));
}

export function recordJobRun(store: SqlStorage, job: core.Job, now: number): void {
  store.exec(
    'INSERT INTO ops_job_runs (job, at) VALUES (?, ?) ON CONFLICT (job) DO UPDATE SET at = excluded.at',
    job,
    now,
  );
}

export function deferJobUntil(store: SqlStorage, job: core.Job, now: number): number | null {
  return core.deferUntil(readGuard(store), now, lastJobRun(store, job), core.JOB_BOUND[job] ?? 0);
}

/** Until when the guard puts off the next backup, given the time of the last complete one (all ms); null for not at all. */
export function backupDeferUntil(store: SqlStorage, nowMs: number, lastMs: number | null): number | null {
  const last = lastMs === null ? null : Math.floor(lastMs / 1000);
  const until = core.deferUntil(readGuard(store), Math.floor(nowMs / 1000), last, core.BACKUP_BOUND);
  return until === null ? null : until * 1000;
}

export async function opsCanary(
  env: Env,
  coordinator: Pick<OpsCoordinatorView, 'sql' | 'backup'>,
  eventId: string,
  now: number,
): Promise<opsWire.CanaryResult> {
  const row = await getEvent(env.DB, sourceId(env), eventId);
  const fields =
    row === null
      ? null
      : {
          state: row.state,
          last_error_code: row.lastErrorCode,
          updated_at: row.updatedAt,
          canary_run_id: row.canaryRunId,
        };
  return core.canaryResult(fields, {
    maintenance: flag(env, 'MAINTENANCE_MODE'),
    processingPaused: flag(env, 'PROCESSING_PAUSED'),
    backupActive: coordinator.backup.holdsLedger(),
    opPaused: readPause(coordinator.sql, now * 1000) !== null,
  });
}

export interface OpsCoordinatorView {
  readonly sql: SqlStorage;
  readonly backup: LedgerBackup;
  usageFacts(now: number): {
    readonly used_tokens: number;
    readonly reserved_tokens: number;
    readonly token_budget: number;
    readonly calls: number;
  };
}

export async function readOpsStatus(
  env: Env,
  coordinator: OpsCoordinatorView,
  now: number,
): Promise<opsWire.OpsStatus> {
  const db = env.DB;
  const source = sourceId(env);
  const store = coordinator.sql;
  const read = db.batch<Record<string, unknown>>([
    db.prepare(views.ACTIVE_COUNTS.sql).bind(source),
    db.prepare(views.ATTENTION_COUNT.sql).bind(source, now - ATTENTION_AGE_SECONDS),
    db.prepare(views.RECEIVED_SINCE.sql).bind(source, now - DAY),
    db.prepare(views.OLDEST_DUE.sql).bind(now),
    db.prepare(mailboxSql.PENDING_BETWEEN.sql).bind(now - MAX_CARRYOVER_DAYS * DAY, now - DAY),
  ]);
  const [[counts, attention, received, due, carried], ready] = await within(
    'd1',
    STATUS_D1_MS,
    Promise.all([read, coordinator.backup.serves()]),
  );
  const usage = coordinator.usageFacts(now);
  const oldestRaw = due?.results[0]?.['at'];
  const sw = switches(env);
  const activeEvents = (counts?.results ?? []).reduce((sum, row) => sum + Math.trunc(Number(row['n'])), 0);
  return core.opsStatus({
    now,
    maintenance: sw.maintenance || !ready,
    processingPaused: sw.processingPaused,
    activeEvents,
    attentionEvents: Math.trunc(Number(attention?.results[0]?.['n'] ?? 0)),
    received24h: Math.trunc(Number(received?.results[0]?.['n'] ?? 0)),
    oldestDueAt: oldestRaw === null || oldestRaw === undefined ? null : Math.trunc(Number(oldestRaw)),
    carryoverOpen: Math.trunc(Number(carried?.results[0]?.['n'] ?? 0)),
    geminiUsed: usage.used_tokens,
    geminiReserved: usage.reserved_tokens,
    geminiBudget: usage.token_budget,
    geminiCalls: usage.calls,
    backup: coordinator.backup.report(now * 1000),
    guard: readGuard(store),
    publicHost: variable(env, 'TODOFY_PUBLIC_HOST'),
    opPause: readPause(store, now * 1000),
  });
}

export function unavailableOpsStatus(env: Env, store: SqlStorage, now: number): opsWire.OpsStatus {
  let current: core.Guard;
  try {
    current = readGuard(store);
  } catch {
    current = core.NORMAL_GUARD;
  }
  return core.unavailableStatus(now, switches(env), current, variable(env, 'TODOFY_PUBLIC_HOST'));
}
