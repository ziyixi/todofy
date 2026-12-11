/**
 * The operation ledger (`ops_runs`, docs/design.md §14 and §15): every run, proposal and undo the guardrails accepted,
 * kept for the policy's audit retention (the Alarm: conditions.ts). The caps count it, the attempts per item and rule are
 * read from it (across a close and a reopen: the item's number stays), the opposite-operation block and the changes in
 * effect too. Its runs and undos wait `queued` for the operation queue (../op-queue.ts), which runs them from the Alarm
 * and writes their dispatch back here (`dispatch`); nothing here calls an app.
 */
import type { ReadRows } from '../items/audit.ts';
import { checkParams, METRICS_MAX, SELFTEST_CODE, type Scalar, type Via } from '../items/schema.ts';
import type { Tier, Undo } from '../ops-policy.ts';
import { FINAL_STATES, type RunState } from './schema.ts';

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
  /** The end of a timed effect Home asked for; null for one without. */
  readonly until: number | null;
  readonly params: Readonly<Record<string, Scalar>>;
  /** An undo's run. */
  readonly undo_of: string | null;
  readonly undone_at: number | null;
  readonly state: RunState;
  /** The item's metrics when the run was accepted: what a `decreased` verification compares with. */
  readonly baseline: Readonly<Record<string, number>>;
  /** When the queue looks at the run next; null once it ended (and for a proposal). */
  readonly next_at: number | null;
  /** The queue's calls for it (sends and reads), and its sends. */
  readonly calls: number;
  readonly sends: number;
  /** Why it was refused, failed or lost (the app's code or Home's); while it waits to be sent again, `not_found`. */
  readonly code: string | null;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  /** When the app says its timed effect ends (it may differ from `until`). */
  readonly effect_until: number | null;
  /** The numbers the app reported with its run. */
  readonly counters: Readonly<Record<string, number>>;
}

/** What the guardrails record: the run as accepted; the dispatch's fields start empty. */
export type NewLedgerRow = Omit<
  LedgerRow,
  | 'undone_at'
  | 'baseline'
  | 'next_at'
  | 'calls'
  | 'sends'
  | 'code'
  | 'started_at'
  | 'finished_at'
  | 'effect_until'
  | 'counters'
> & { readonly baseline?: Readonly<Record<string, number>> };

/** The queue's write of a run's dispatch (../op-queue.ts). */
export type Dispatch = Pick<
  LedgerRow,
  'state' | 'next_at' | 'calls' | 'sends' | 'code' | 'started_at' | 'finished_at' | 'effect_until' | 'counters'
>;

interface Row extends Record<string, SqlStorageValue> {
  run_id: string;
  at: number;
  via: string;
  lease_id: string | null;
  request_id: string | null;
  item: number | null;
  rule_id: string | null;
  kind: string;
  app: string;
  op: string;
  tier: string;
  undo: string;
  target: string | null;
  until: number | null;
  params: string;
  undo_of: string | null;
  undone_at: number | null;
  state: string;
  baseline: string;
  next_at: number | null;
  calls: number;
  sends: number;
  code: string | null;
  started_at: number | null;
  finished_at: number | null;
  effect_until: number | null;
  counters: string;
}

function fromRow(row: Row): LedgerRow {
  return {
    ...row,
    via: row.via as Via,
    kind: row.kind as RunKind,
    tier: row.tier as Tier,
    undo: row.undo as Undo,
    state: row.state as RunState,
    params: JSON.parse(row.params) as Record<string, Scalar>,
    baseline: JSON.parse(row.baseline) as Record<string, number>,
    counters: JSON.parse(row.counters) as Record<string, number>,
  };
}

/** Finite numbers by Code keys, at most METRICS_MAX: an item's metrics, a run's counters; anything else is left out. */
export function numbers(value: Readonly<Record<string, unknown>>): Record<string, number> {
  const kept = Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .slice(0, METRICS_MAX);
  return checkParams(Object.fromEntries(kept)) === null ? {} : Object.fromEntries(kept);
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

/**
 * The states in which a run's effect may hold: waiting, under way, done, or no longer followed once sent (it may hold,
 * so it is listed); a run lost before it was ever sent never acted.
 */
const EFFECT_STATES = "state IN ('queued','sent','running','succeeded','lost') AND NOT (state = 'lost' AND sends = 0)";

/** When a timed effect of `row` ends: the app's word once it gave one, else what Home asked for. */
export function effectEnd(row: Pick<LedgerRow, 'effect_until' | 'until'>): number | null {
  return row.effect_until ?? row.until;
}

/**
 * Whether `row` is a change still in effect at `now`: a run neither failed, refused, lost unsent nor undone, timed and
 * not yet ended, or one only the owner can undo (manual).
 */
export function inEffect(row: LedgerRow, now: number): boolean {
  const end = effectEnd(row);
  const acting =
    row.state === 'queued' ||
    row.state === 'sent' ||
    row.state === 'running' ||
    row.state === 'succeeded' ||
    (row.state === 'lost' && row.sends > 0);
  return (
    row.kind === 'run' &&
    row.undone_at === null &&
    acting &&
    ((row.undo === 'expires' && end !== null && end > now) || row.undo === 'manual')
  );
}

/** Whether a run in `state` has ended. */
export function isFinal(state: RunState): boolean {
  return FINAL_STATES.includes(state);
}

export class Ledger {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  /**
   * Records `row` (its parameters in the closed schema; a value outside it is a bug and throws), with the numbers of its
   * baseline. A queued run or undo is due for the queue at once.
   */
  record(row: NewLedgerRow): LedgerRow {
    const params = checkParams(row.params);
    if (params === null) throw new Error('invalid_ledger');
    const baseline = numbers(row.baseline ?? {});
    const nextAt = row.state === 'queued' ? row.at : null;
    this.sql.exec(
      `INSERT INTO ops_runs (run_id, at, via, lease_id, request_id, item, rule_id, kind, app, op, tier, undo, target, until, params, undo_of,
        undone_at, state, baseline, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      row.run_id,
      row.at,
      row.via,
      row.lease_id,
      row.request_id,
      row.item,
      row.rule_id,
      row.kind,
      row.app,
      row.op,
      row.tier,
      row.undo,
      row.target,
      row.until,
      JSON.stringify(params),
      row.undo_of,
      row.state,
      JSON.stringify(baseline),
      nextAt,
    );
    return {
      ...row,
      params,
      baseline,
      undone_at: null,
      next_at: nextAt,
      calls: 0,
      sends: 0,
      code: null,
      started_at: null,
      finished_at: null,
      effect_until: null,
      counters: {},
    };
  }

  get(runId: string): LedgerRow | null {
    const row = this.readRows<Row>('SELECT * FROM ops_runs WHERE run_id = ?', runId)[0];
    return row === undefined ? null : fromRow(row);
  }

  /** Marks run `runId` undone at `now` (once). */
  markUndone(runId: string, now: number): void {
    this.sql.exec('UPDATE ops_runs SET undone_at = ? WHERE run_id = ? AND undone_at IS NULL', now, runId);
  }

  /** Run `runId` is in effect again: its undo was refused or failed (../op-queue.ts). */
  markNotUndone(runId: string): void {
    this.sql.exec('UPDATE ops_runs SET undone_at = NULL WHERE run_id = ?', runId);
  }

  /**
   * The counts the caps judge a new run of `app`'s `op` by, since `dayStart`, for round `leaseId` (null: not a round's).
   * Home's self-test item's runs and proposals count towards none of the round's, the app's or the T1 caps: they touch
   * nothing real (selftest.ts); its operations' own day counts them.
   */
  counts(dayStart: number, leaseId: string | null, app: string, op: string): DayCounts {
    const row = this.readRows<{ round: number | null; app: number | null; t1: number | null; op: number | null }>(
      `SELECT
        sum(real AND lease_id IS NOT NULL AND lease_id = ? AND kind IN ('run','proposal')) AS round,
        sum(real AND at >= ? AND kind = 'run' AND app = ?) AS app,
        sum(real AND at >= ? AND kind = 'run' AND tier = 'T1') AS t1,
        sum(at >= ? AND kind = 'run' AND via = 'ops' AND app = ? AND op = ?) AS op
      FROM (SELECT *, item IS NOT (SELECT number FROM ops_items WHERE app = 'dashboard' AND code = ?) AS real FROM ops_runs WHERE at >= ? OR lease_id = ?)`,
      leaseId,
      dayStart,
      app,
      dayStart,
      dayStart,
      app,
      op,
      SELFTEST_CODE,
      dayStart,
      leaseId,
    )[0];
    return { round: row?.round ?? 0, app: row?.app ?? 0, t1: row?.t1 ?? 0, op: row?.op ?? 0 };
  }

  /** The agent's automatic attempts (runs and proposals) on item `item` under rule `ruleId` since `since`. */
  attempts(item: number, ruleId: string, since: number): number {
    return (
      this.readRows<{ n: number }>(
        "SELECT count(*) AS n FROM ops_runs WHERE item = ? AND rule_id = ? AND at >= ? AND via = 'ops' AND kind IN ('run','proposal')",
        item,
        ruleId,
        since,
      )[0]?.n ?? 0
    );
  }

  /** When the owner last undid `app`'s `op` on `target` at or after `since` (the change they reversed), or null. */
  reversedAt(app: string, op: string, target: string | null, since: number): number | null {
    return (
      this.readRows<{ at: number | null }>(
        "SELECT max(at) AS at FROM ops_runs WHERE kind = 'undo' AND app = ? AND op = ? AND target IS ? AND at >= ?",
        app,
        op,
        target,
        since,
      )[0]?.at ?? null
    );
  }

  /**
   * When the pause in force of `app`'s timed `op` on `target` ends: the latest end of its runs still in effect at `now`
   * (by the app's word once it gave one), or null when none is.
   */
  pauseEnd(app: string, op: string, target: string | null, now: number): number | null {
    return (
      this.readRows<{ at: number | null }>(
        `SELECT max(coalesce(effect_until, until)) AS at FROM ops_runs WHERE kind = 'run' AND undone_at IS NULL
          AND ${EFFECT_STATES} AND undo = 'expires' AND app = ? AND op = ? AND target IS ? AND coalesce(effect_until, until) > ?`,
        app,
        op,
        target,
        now,
      )[0]?.at ?? null
    );
  }

  /**
   * The changes in effect at `now`: runs of an operation that expires, not yet ended (by the app's word once it gave
   * one), or that only the owner can undo (manual), neither failed, refused nor undone; oldest first, at most `limit`.
   */
  inEffect(now: number, limit: number): LedgerRow[] {
    return this.readRows<Row>(
      `SELECT * FROM ops_runs WHERE kind = 'run' AND undone_at IS NULL AND ${EFFECT_STATES}
        AND ((undo = 'expires' AND coalesce(effect_until, until) > ?) OR undo = 'manual') ORDER BY at, run_id LIMIT ?`,
      now,
      limit,
    ).map(fromRow);
  }

  /** Item `item`'s runs (not its proposals or undos), newest first, at most `limit`. */
  runsOf(item: number, limit: number): LedgerRow[] {
    return this.readRows<Row>(
      "SELECT * FROM ops_runs WHERE item = ? AND kind = 'run' ORDER BY at DESC, rowid DESC LIMIT ?",
      item,
      limit,
    ).map(fromRow);
  }

  /** The runs and undos due at `now` for the queue, the longest waiting first, at most `limit`. */
  due(now: number, limit: number): LedgerRow[] {
    return this.readRows<Row>(
      'SELECT * FROM ops_runs WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, rowid LIMIT ?',
      now,
      limit,
    ).map(fromRow);
  }

  /** When the next run or undo is due for the queue, or null when none waits. */
  nextDue(): number | null {
    return (
      this.readRows<{ at: number | null }>('SELECT min(next_at) AS at FROM ops_runs WHERE next_at IS NOT NULL')[0]
        ?.at ?? null
    );
  }

  /** Writes the queue's `dispatch` of run `runId`, its counters in the closed schema. */
  dispatch(runId: string, dispatch: Dispatch): void {
    this.sql.exec(
      `UPDATE ops_runs SET state = ?, next_at = ?, calls = ?, sends = ?, code = ?, started_at = ?, finished_at = ?, effect_until = ?,
        counters = ? WHERE run_id = ?`,
      dispatch.state,
      dispatch.next_at,
      dispatch.calls,
      dispatch.sends,
      dispatch.code,
      dispatch.started_at,
      dispatch.finished_at,
      dispatch.effect_until,
      JSON.stringify(numbers(dispatch.counters)),
      runId,
    );
  }
}

/**
 * At a restore's end (../restore.ts): a run the backup holds unfinished is never continued, since the source may have
 * sent or ended it after the backup was taken. It ends `lost` (`restored`), and nothing is due.
 */
export function endRestoredRuns(sql: SqlStorage, now: number): void {
  sql.exec(
    `UPDATE ops_runs SET state = 'lost', code = 'restored', next_at = NULL, finished_at = coalesce(finished_at, ?)
    WHERE state IN ('queued','sent','running')`,
    now,
  );
}
