/**
 * ops.catalog.v1 inside TodofyCore (core/op-catalog.ts has the rules): the run ledger and the alarm's step.
 */
import type { RunOpInput } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalogWire from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import * as rules from '../core/op-catalog.ts';
import type * as opsRules from '../core/ops.ts';
import * as ledgerSql from '../core/sql/ledger.ts';
import { sourceId, type Env } from '../env.ts';
import { getEvent, type EventRow } from './ledger.ts';
import { setPause, switches } from './ops.ts';
import { asStr, nowMs as clockMs, optStr } from './util.ts';

export const DO_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS op_runs (run_id TEXT PRIMARY KEY, input TEXT NOT NULL, op TEXT NOT NULL, day TEXT NOT NULL, started_ms INTEGER NOT NULL, outcome TEXT, code TEXT, finished_ms INTEGER, work TEXT) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs (op, day)',
  'CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs (started_ms)',
  'CREATE INDEX IF NOT EXISTS op_runs_open ON op_runs (started_ms) WHERE outcome IS NULL',
] as const;

const COLUMNS = 'run_id, input, op, started_ms, outcome, code, finished_ms, work';
const STARTED = "(outcome IS NULL OR outcome <> 'refused')";

export class LedgerFull extends Error {
  constructor() {
    super('unavailable');
    this.name = 'LedgerFull';
  }
}

interface OpRunRow {
  readonly run_id: string;
  readonly input: string;
  readonly op: string;
  readonly started_ms: number;
  readonly outcome: string | null;
  readonly code: string | null;
  readonly finished_ms: number | null;
  readonly work: string | null;
}

function toRunRow(raw: Record<string, unknown>): OpRunRow {
  return {
    run_id: asStr(raw['run_id']),
    input: asStr(raw['input']),
    op: asStr(raw['op']),
    started_ms: Math.trunc(Number(raw['started_ms'])),
    outcome: optStr(raw['outcome']),
    code: optStr(raw['code']),
    finished_ms:
      raw['finished_ms'] === null || raw['finished_ms'] === undefined ? null : Math.trunc(Number(raw['finished_ms'])),
    work: optStr(raw['work']),
  };
}

function heldCode(sw: opsRules.Switches): string | null {
  if (sw.maintenance) return 'maintenance';
  if (sw.processingPaused) return 'processing_paused';
  return sw.opPaused ? 'op_paused' : null;
}

export class OpRuns {
  readonly store: SqlStorage;
  readonly expire: boolean;

  constructor(store: SqlStorage, expire = true) {
    this.store = store;
    this.expire = expire;
  }

  row(runId: string): OpRunRow | null {
    const rows = this.store.exec(`SELECT ${COLUMNS} FROM op_runs WHERE run_id = ?`, runId).toArray();
    return rows[0] === undefined ? null : toRunRow(rows[0]);
  }

  openRun(): OpRunRow | null {
    const rows = this.store
      .exec(`SELECT ${COLUMNS} FROM op_runs WHERE outcome IS NULL ORDER BY started_ms LIMIT 1`)
      .toArray();
    return rows[0] === undefined ? null : toRunRow(rows[0]);
  }

  startedToday(op: string, nowMs: number): number {
    const row = this.store
      .exec(`SELECT count(*) AS n FROM op_runs WHERE op = ? AND day = ? AND ${STARTED}`, op, rules.utcDay(nowMs))
      .one();
    return Math.trunc(Number(row['n']));
  }

  known(request: RunOpInput, key: string, nowMs: number, sw: opsRules.Switches): catalogWire.OpRun | null {
    const existing = this.row(request.runId);
    if (existing === null) return null;
    if (existing.input === key) return this.view(existing, nowMs, sw);
    return rules.opRunAnswer({
      runId: request.runId,
      op: request.op,
      state: rules.REFUSED,
      code: 'run_id_reused',
      startedMs: nowMs,
      finishedMs: nowMs,
    });
  }

  record(input: {
    readonly request: RunOpInput;
    readonly key: string;
    readonly code: string | null;
    readonly events: readonly string[];
    readonly nowMs: number;
  }): OpRunRow {
    const { request, key, code, events, nowMs } = input;
    this.store.exec(
      "DELETE FROM op_runs WHERE outcome = 'refused' AND started_ms < ?",
      nowMs - rules.REFUSED_RETENTION_MS,
    );
    this.store.exec(
      'DELETE FROM op_runs WHERE finished_ms IS NOT NULL AND started_ms < ?',
      nowMs - rules.RUN_RETENTION_MS,
    );
    const kind = code !== null ? "outcome = 'refused'" : STARTED;
    const held = Math.trunc(Number(this.store.exec(`SELECT count(*) AS n FROM op_runs WHERE ${kind}`).one()['n']));
    if (held >= (code !== null ? rules.MAX_REFUSED : rules.MAX_RUNS)) throw new LedgerFull();
    this.store.exec(
      'INSERT INTO op_runs (run_id, input, op, day, started_ms, outcome, code, finished_ms, work) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      request.runId,
      key,
      request.op,
      rules.utcDay(nowMs),
      nowMs,
      code !== null ? rules.REFUSED : null,
      code,
      code !== null ? nowMs : null,
      code !== null ? null : new rules.Work({ events: [...events] }).text(),
    );
    const inserted = this.row(request.runId);
    if (inserted === null) throw new Error('op_runs insert missing');
    return inserted;
  }

  save(runId: string, work: rules.Work): void {
    this.store.exec('UPDATE op_runs SET work = ? WHERE run_id = ? AND outcome IS NULL', work.text(), runId);
  }

  finish(runId: string, state: string, code: string | null, work: rules.Work, nowMs: number): void {
    this.store.exec(
      'UPDATE op_runs SET outcome = ?, code = ?, finished_ms = ?, work = ? WHERE run_id = ? AND outcome IS NULL',
      state,
      code,
      nowMs,
      work.text(),
      runId,
    );
  }

  settle(runId: string, op: string, work: rules.Work, nowMs: number): boolean {
    const cap = rules.OPERATION_TABLE[op]?.modelMicrousd ?? 0;
    const ended = rules.verdict(work, cap);
    if (ended === null) {
      this.save(runId, work);
      return false;
    }
    this.finish(runId, ended[0], ended[1], work, nowMs);
    return true;
  }

  stop(row: OpRunRow, nowMs: number, sw: opsRules.Switches): boolean {
    const expired = this.expire && nowMs - row.started_ms >= rules.RUN_EXPIRY_MS;
    const code = heldCode(sw) ?? (expired ? 'run_expired' : null);
    if (code === null) return false;
    this.finish(row.run_id, rules.FAILED, code, rules.Work.of(row.work), nowMs);
    return true;
  }

  view(initial: OpRunRow, nowMs: number, sw: opsRules.Switches): catalogWire.OpRun {
    let row = initial;
    if (row.outcome === null && this.stop(row, nowMs, sw)) {
      row = this.row(row.run_id) ?? row;
    }
    if (row.op === rules.PAUSE_PROCESSING) {
      return rules.opRunAnswer({
        runId: row.run_id,
        op: row.op,
        startedMs: row.started_ms,
        state: row.outcome ?? rules.FAILED,
        code: row.code,
        finishedMs: row.finished_ms,
        effectUntil: rules.effectUntilMs(row.op, row.outcome, row.input, row.started_ms),
        counters: JSON.parse(row.work || '{}') as Record<string, number>,
      });
    }
    const work = rules.Work.of(row.work);
    if (row.outcome === null) {
      return rules.opRunAnswer({
        runId: row.run_id,
        op: row.op,
        startedMs: row.started_ms,
        state: rules.activeState(work),
        counters: work.counters(),
      });
    }
    return rules.opRunAnswer({
      runId: row.run_id,
      op: row.op,
      startedMs: row.started_ms,
      state: row.outcome,
      code: row.code,
      finishedMs: row.finished_ms,
      counters: row.outcome === rules.REFUSED ? {} : work.counters(),
    });
  }
}

export interface OpCatalogCore {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly running: boolean;
  runFitsBudget(now: number): boolean;
  summarizeEvent(row: EventRow, now: number, attempt: Attempt | null): Promise<void>;
}

function hasUnfinished(runs: OpRuns, nowMs: number, sw: opsRules.Switches): boolean {
  const row = runs.openRun();
  return row !== null && !runs.stop(row, nowMs, sw);
}

function runPause(input: {
  readonly core: OpCatalogCore;
  readonly runs: OpRuns;
  readonly request: RunOpInput;
  readonly key: string;
  readonly nowMs: number;
  readonly sw: opsRules.Switches;
}): catalogWire.OpRun {
  const { core, runs, request, key, nowMs, sw } = input;
  const code = rules.pauseRefusal(request, sw.maintenance, nowMs);
  let row = runs.record({ request, key, code, events: [], nowMs });
  if (code === null) {
    const counters = setPause(core.sql, request.runId, rules.untilMs(request), nowMs);
    core.sql.exec(
      'UPDATE op_runs SET outcome = ?, finished_ms = ?, work = ? WHERE run_id = ? AND outcome IS NULL',
      rules.SUCCEEDED,
      nowMs,
      JSON.stringify(counters),
      request.runId,
    );
    row = runs.row(request.runId) ?? row;
  }
  return runs.view(row, nowMs, sw);
}

export async function runOp(core: OpCatalogCore, request: RunOpInput, nowMs: number): Promise<catalogWire.OpRun> {
  const runs = new OpRuns(core.sql, !core.running);
  const sw = switches(core.env, core.sql, nowMs);
  const key = rules.inputKey(request);
  const known = runs.known(request, key, nowMs, sw);
  if (known !== null) return known;
  if (request.op === rules.PAUSE_PROCESSING) return runPause({ core, runs, request, key, nowMs, sw });

  const buildFacts = (): rules.RunFacts => ({
    maintenance: sw.maintenance,
    processingPaused: sw.processingPaused,
    startedToday: rules.OPERATION_TABLE[request.op] !== undefined ? runs.startedToday(request.op, nowMs) : 0,
    opPaused: sw.opPaused,
    active: hasUnfinished(runs, nowMs, sw),
    budgetFits: core.runFitsBudget(Math.floor(nowMs / 1000)),
  });

  let code = rules.refusal(request, buildFacts(), null);
  let events: string[] = [];
  if (code === null) {
    const page = await core.env.DB.prepare(ledgerSql.STUCK.sql)
      .bind(sourceId(core.env), rules.MAX_EVENTS)
      .all<{ event_id: string }>();
    events = page.results.map((item) => item.event_id);
    const raceKnown = runs.known(request, key, nowMs, sw);
    if (raceKnown !== null) return raceKnown;
    code = rules.refusal(request, buildFacts(), events.length);
  }
  const row = runs.record({ request, key, code, events: code !== null ? [] : events, nowMs });
  return runs.view(row, nowMs, sw);
}

export function readOpRun(core: OpCatalogCore, runId: string, nowMs: number): catalogWire.OpRun | null {
  const runs = new OpRuns(core.sql, !core.running);
  const row = runs.row(runId);
  return row === null ? null : runs.view(row, nowMs, switches(core.env, core.sql, nowMs));
}

export function holdOpRun(core: OpCatalogCore, nowMs: number): void {
  const runs = new OpRuns(core.sql);
  const row = runs.openRun();
  if (row !== null) runs.stop(row, nowMs, switches(core.env, core.sql, nowMs));
}

export function currentOpEvent(core: OpCatalogCore): string | null {
  const row = new OpRuns(core.sql).openRun();
  return row === null ? null : rules.Work.of(row.work).current;
}

export class Attempt {
  private readonly runs: OpRuns;
  private readonly runId: string;
  private readonly op: string;
  private readonly work: rules.Work;

  constructor(runs: OpRuns, row: OpRunRow, work: rules.Work) {
    this.runs = runs;
    this.runId = row.run_id;
    this.op = row.op;
    this.work = work;
  }

  begin(eventId: string, version: number): void {
    this.work.begin(eventId, version);
    this.runs.save(this.runId, this.work);
  }

  charge(cost: number | null): void {
    this.work.charge(cost);
    this.runs.save(this.runId, this.work);
  }

  noBudget(): void {
    this.work.current = null;
    this.work.charged = false;
    this.runs.finish(this.runId, rules.FAILED, 'llm_budget_exhausted', this.work, clockMs());
  }

  end(outcome: rules.WorkOutcome): void {
    this.work.end(outcome);
    this.runs.settle(this.runId, this.op, this.work, clockMs());
  }
}

export async function stepOpRun(core: OpCatalogCore, nowMs: number): Promise<boolean> {
  const runs = new OpRuns(core.sql);
  const row = runs.openRun();
  if (row === null || runs.stop(row, nowMs, switches(core.env, core.sql, nowMs))) return row !== null;
  const work = rules.Work.of(row.work);
  if (work.current !== null) {
    const lostRow = await getEvent(core.env.DB, sourceId(core.env), work.current);
    rules.settleLost(work, lostRow?.state ?? null, lostRow?.version ?? null);
  }
  if (runs.settle(row.run_id, row.op, work, nowMs)) return true;
  const nextEventId = work.events[work.position] ?? '';
  const event = await getEvent(core.env.DB, sourceId(core.env), nextEventId);
  const attempt = new Attempt(runs, row, work);
  if (event === null || !rules.retryable(event.state, event.lastErrorCode, event.canary)) {
    attempt.end('skipped');
    return true;
  }
  await core.summarizeEvent(event, Math.floor(nowMs / 1000), attempt);
  return true;
}
