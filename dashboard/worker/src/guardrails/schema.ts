/**
 * The guardrails' tables in HomeState's SQLite (docs/design.md §14) and the closed codes their refusals answer. Every
 * table is bounded: by the policy's audit retention (the Alarm's prune), by its own row limit, or both.
 *
 * - `ops_runs`: the operation ledger: every run the guardrails accepted, with who asked, the item, the app,
 *   operation, tier, target and timed end, and the item's metrics then (`baseline`); the caps, a card's tries, the
 *   opposite-operation block and the changes in effect are read from it. The operation queue (../op-queue.ts) runs its
 *   `queued` rows from the Alarm and writes their dispatch here: its state, when it looks next (`next_at`), its calls
 *   and sends, the app's code, start, end, effect end and counters. `rule_id`, the kind `proposal` and the state
 *   `proposed` are of releases before the cards, the kind `undo` and `undo_of` of those with the quota brake: nothing
 *   writes them, but a restore takes the rows a backup holds.
 * - `ops_requests`: `/ops-owner`'s and Home's request ids and their first answers, with the write's cap class.
 * - `ops_fix_locks`: the repair run's lock of an item. `approval` and `ci_failures` are of those older releases too.
 *
 * The switches are a document of HomeState's `state` table (switches.ts).
 */
import { VIAS } from '../items/schema.ts';

/** Request ids kept at most, besides their retention. */
export const REQUESTS_MAX = 1024;
/** A request id's first answer is kept this long: past any cap day. */
export const REQUEST_KEEP_MS = 2 * 86_400_000;
/** A stored answer's bound, in characters of its JSON. */
export const RESULT_MAX = 4096;

const VIAS_SQL = VIAS.map((via) => `'${via}'`).join(',');

/**
 * A ledger row's state: a run is `queued` until the operation queue sends it, `sent` while its answer is not known (a lost one, or Home's own operation interrupted), `running` once
 * the app holds it, and ends `succeeded`, `failed` (the app's run failed), `refused` (never started: the app's code or
 * Home's) or `lost` (Home stopped following it without the app's last word: a run it can no longer read, or one a
 * restore brought back unfinished).
 */
export const RUN_STATES = ['proposed', 'queued', 'sent', 'running', 'succeeded', 'failed', 'refused', 'lost'] as const;
/** A run's (`proposed` only ever stood on a proposal). */
export type RunState = Exclude<(typeof RUN_STATES)[number], 'proposed'>;
const RUN_STATES_SQL = RUN_STATES.map((state) => `'${state}'`).join(',');

/** The tables (state-store.ts SCHEMA), created at every start; the backup copies them (backup.ts). */
export const GUARD_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ops_runs (
    run_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    via TEXT NOT NULL CHECK (via IN (${VIAS_SQL})),
    lease_id TEXT,
    request_id TEXT,
    item INTEGER,
    rule_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('run','proposal','undo')),
    app TEXT NOT NULL,
    op TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('T1','T2')),
    undo TEXT NOT NULL CHECK (undo IN ('expires','idempotent','manual')),
    target TEXT,
    until INTEGER,
    params TEXT NOT NULL CHECK (length(params) <= 2048),
    undo_of TEXT,
    undone_at INTEGER,
    state TEXT NOT NULL CHECK (state IN (${RUN_STATES_SQL})),
    baseline TEXT NOT NULL DEFAULT '{}' CHECK (length(baseline) <= 2048),
    next_at INTEGER,
    calls INTEGER NOT NULL DEFAULT 0,
    sends INTEGER NOT NULL DEFAULT 0,
    code TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    effect_until INTEGER,
    counters TEXT NOT NULL DEFAULT '{}' CHECK (length(counters) <= 1024),
    CHECK (lease_id IS NOT NULL OR request_id IS NOT NULL)
  )`,
  'CREATE INDEX IF NOT EXISTS ops_runs_by_at ON ops_runs (at)',
  'CREATE INDEX IF NOT EXISTS ops_runs_by_item ON ops_runs (item, rule_id, at)',
  // The queue's due runs (../op-queue.ts), without reading the ledger's history.
  'CREATE INDEX IF NOT EXISTS ops_runs_due ON ops_runs (next_at) WHERE next_at IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS ops_requests (
    request_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    digest TEXT NOT NULL,
    class TEXT NOT NULL,
    ok INTEGER NOT NULL CHECK (ok IN (0,1)),
    result TEXT NOT NULL CHECK (length(result) <= ${String(RESULT_MAX)})
  )`,
  'CREATE INDEX IF NOT EXISTS ops_requests_by_at ON ops_requests (at)',
  `CREATE TABLE IF NOT EXISTS ops_fix_locks (
    item INTEGER PRIMARY KEY,
    lock_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    taken_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    approval TEXT NOT NULL,
    ci_failures INTEGER NOT NULL
  )`,
];

/**
 * Tables no release makes any more: the ops rounds and the owner's one-time decision tokens of those before the cards
 * (items/move.ts drops them), and the quota brake's last order to each app (state-store.ts SCHEMA drops it). No backup
 * holds them, and a restore leaves out those an older backup still names.
 */
export const RETIRED_TABLES: readonly string[] = ['ops_rounds', 'ops_tokens', 'guard_applied'];

/**
 * Why the guardrails refused a write, beyond the inbox's own codes (items/machine.ts Refusal, store.ts). None carries a
 * policy value: a cap's refusal names no cap's size.
 */
export type GuardRefusal =
  // The connection or the switches.
  | 'connection_not_allowed'
  | 'agent_off'
  | 'agent_read_only'
  | 'switch_off'
  | 'switch_read_only'
  // The repair run's lock.
  | 'lock_invalid'
  // The operation.
  | 'op_unknown'
  | 'not_available'
  | 'home_only'
  | 'target_missing'
  // Counts.
  | 'cap_exhausted'
  | 'opposite_op'
  // A run of a timed operation that would end its pause in force sooner.
  | 'pause_in_force'
  | 'passkey_required'
  // The owner's commands and request ids.
  | 'not_whitelisted'
  | 'not_yet_available'
  | 'request_conflict';

/** Where on Home a request only Home takes is made: a relative path, never a host. */
export const HOME_PATH = '/#/items';
