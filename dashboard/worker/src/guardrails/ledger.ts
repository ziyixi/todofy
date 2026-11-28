/**
 * The operation ledger (`ops_runs`, docs/design.md §14): every run, proposal and undo the guardrails accepted, kept for
 * the policy's audit retention (the Alarm: conditions.ts). The caps count it, the attempts per item and rule are read from it (across a close and
 * a reopen: the item's number stays), the opposite-operation block and the changes in effect too. Its runs wait
 * `queued` for the dispatcher of a later release; nothing here calls an app.
 */
import type { ReadRows } from '../items/audit.ts';
import { checkParams, type Scalar, type Via } from '../items/schema.ts';
import type { Tier, Undo } from '../ops-policy.ts';

export type RunKind = 'run' | 'proposal' | 'undo';

export interface LedgerRow {
  readonly run_id: string;
  readonly at: number;
  readonly via: Via;
  readonly lease_id: string | null;
  readonly request_id: string | null;
  readonly item: number | null;
  readonly rule_id: string | null;
  readonly kind: RunKind;
  readonly app: string;
  readonly op: string;
  readonly tier: Tier;
  readonly undo: Undo;
  readonly target: string | null;
  /** The end of a timed effect; null for one without. */
  readonly until: number | null;
  readonly params: Readonly<Record<string, Scalar>>;
  /** An undo's run. */
  readonly undo_of: string | null;
  readonly undone_at: number | null;
  readonly state: string;
}

interface Row extends Record<string, SqlStorageValue> {
  run_id: string; at: number; via: string; lease_id: string | null; request_id: string | null; item: number | null; rule_id: string | null;
  kind: string; app: string; op: string; tier: string; undo: string; target: string | null; until: number | null; params: string;
  undo_of: string | null; undone_at: number | null; state: string;
}

function fromRow(row: Row): LedgerRow {
  return { ...row, via: row.via as Via, kind: row.kind as RunKind, tier: row.tier as Tier, undo: row.undo as Undo, params: JSON.parse(row.params) as Record<string, Scalar> };
}

/** What the caps count: the runs, proposals and undos accepted since a day's start. */
export interface DayCounts {
  /** Runs and proposals of the round's lease. */
  readonly round: number;
  /** Runs in the operation's app, by anyone. */
  readonly app: number;
  /** T1 runs, by anyone. */
  readonly t1: number;
  /** The agent's runs of this very operation. */
  readonly op: number;
}

/** Whether `row` is a change still in effect at `now`: a run, not refused or undone, timed and not yet ended, or manual. */
export function inEffect(row: LedgerRow, now: number): boolean {
  return row.kind === 'run' && row.undone_at === null && row.state !== 'refused'
    && ((row.undo === 'expires' && row.until !== null && row.until > now) || row.undo === 'manual');
}

export class Ledger {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  /** Records `row` (its parameters in the closed schema; a value outside it is a bug and throws). */
  record(row: Omit<LedgerRow, 'undone_at'>): LedgerRow {
    const params = checkParams(row.params);
    if (params === null) throw new Error('invalid_ledger');
    this.sql.exec(`INSERT INTO ops_runs (run_id, at, via, lease_id, request_id, item, rule_id, kind, app, op, tier, undo, target, until, params, undo_of,
        undone_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    row.run_id, row.at, row.via, row.lease_id, row.request_id, row.item, row.rule_id, row.kind, row.app, row.op, row.tier, row.undo, row.target,
    row.until, JSON.stringify(params), row.undo_of, row.state);
    return { ...row, undone_at: null };
  }

  get(runId: string): LedgerRow | null {
    const row = this.readRows<Row>('SELECT * FROM ops_runs WHERE run_id = ?', runId)[0];
    return row === undefined ? null : fromRow(row);
  }

  /** Marks run `runId` undone at `now`. */
  markUndone(runId: string, now: number): void {
    this.sql.exec('UPDATE ops_runs SET undone_at = ? WHERE run_id = ?', now, runId);
  }

  /** The counts the caps judge a new run of `app`'s `op` by, since `dayStart`, for round `leaseId` (null: not a round's). */
  counts(dayStart: number, leaseId: string | null, app: string, op: string): DayCounts {
    const row = this.readRows<{ round: number | null; app: number | null; t1: number | null; op: number | null }>(`SELECT
        sum(lease_id IS NOT NULL AND lease_id = ? AND kind IN ('run','proposal')) AS round,
        sum(at >= ? AND kind = 'run' AND app = ?) AS app,
        sum(at >= ? AND kind = 'run' AND tier = 'T1') AS t1,
        sum(at >= ? AND kind = 'run' AND via = 'ops' AND app = ? AND op = ?) AS op
      FROM ops_runs WHERE at >= ? OR lease_id = ?`,
    leaseId, dayStart, app, dayStart, dayStart, app, op, dayStart, leaseId)[0];
    return { round: row?.round ?? 0, app: row?.app ?? 0, t1: row?.t1 ?? 0, op: row?.op ?? 0 };
  }

  /** The agent's automatic attempts (runs and proposals) on item `item` under rule `ruleId` since `since`. */
  attempts(item: number, ruleId: string, since: number): number {
    return this.readRows<{ n: number }>("SELECT count(*) AS n FROM ops_runs WHERE item = ? AND rule_id = ? AND at >= ? AND via = 'ops' AND kind IN ('run','proposal')",
      item, ruleId, since)[0]?.n ?? 0;
  }

  /** When the owner last undid `app`'s `op` on `target` at or after `since` (the change they reversed), or null. */
  reversedAt(app: string, op: string, target: string | null, since: number): number | null {
    return this.readRows<{ at: number | null }>("SELECT max(at) AS at FROM ops_runs WHERE kind = 'undo' AND app = ? AND op = ? AND target IS ? AND at >= ?",
      app, op, target, since)[0]?.at ?? null;
  }

  /**
   * The changes in effect at `now`: runs of an operation that expires, not yet ended, or that only the owner can undo
   * (manual), not undone; oldest first, at most `limit`.
   */
  inEffect(now: number, limit: number): LedgerRow[] {
    return this.readRows<Row>(`SELECT * FROM ops_runs WHERE kind = 'run' AND undone_at IS NULL AND state != 'refused'
        AND ((undo = 'expires' AND until > ?) OR undo = 'manual') ORDER BY at, run_id LIMIT ?`, now, limit).map(fromRow);
  }
}
