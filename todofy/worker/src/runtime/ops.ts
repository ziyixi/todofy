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

export const DO_SCHEMA = [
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
    publicHost: variable(env, 'TODOFY_PUBLIC_HOST'),
    opPause: readPause(store, now * 1000),
  });
}

export function unavailableOpsStatus(env: Env, now: number): opsWire.OpsStatus {
  return core.unavailableStatus(now, switches(env), variable(env, 'TODOFY_PUBLIC_HOST'));
}
