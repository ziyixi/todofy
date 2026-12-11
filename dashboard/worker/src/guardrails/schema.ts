/**
 * The guardrails' tables in HomeState's SQLite (docs/design.md §14) and the closed codes their refusals answer. Every
 * table is bounded: by the policy's audit retention (the Alarm's prune), by its own row limit, or both.
 *
 * - `ops_rounds`: one row per ops round, its lease's id, token hash, start, expiry and end.
 * - `ops_runs`: the operation ledger: every run, proposal and undo the guardrails accepted, with who asked, the item and
 *   rule, the app, operation, tier, target and timed end, the item's metrics then (`baseline`); the caps, the attempts,
 *   the opposite-operation block and the changes in effect are read from it. The operation queue (../op-queue.ts) runs
 *   its `queued` rows from the Alarm and writes their dispatch here: its state, when it looks next (`next_at`), its
 *   calls and sends, the app's code, start, end, effect end and counters.
 * - `ops_tokens`: the owner's one-time decision tokens, hashed, each bound to an item's version.
 * - `ops_requests`: `/ops-owner`'s request ids and their first answers, with the write's cap class.
 * - `ops_fix_locks`: a fix run's lock of an approved item, and the CI failures counted against the approval.
 *
 * The switches and the incidents the guardrails raise are documents of HomeState's `state` table (switches.ts).
 */
import { VIAS } from '../items/schema.ts';

/** Rows a table keeps at most besides its retention (rounds, requests, tokens). */
export const ROUNDS_MAX = 2048;
export const REQUESTS_MAX = 1024;
export const TOKENS_MAX = 256;
/** A request id's first answer is kept this long: past any cap day. */
export const REQUEST_KEEP_MS = 2 * 86_400_000;
/** A stored answer's bound, in characters of its JSON. */
export const RESULT_MAX = 4096;

const VIAS_SQL = VIAS.map((via) => `'${via}'`).join(',');

/**
 * A ledger row's state: a proposal waits for the owner (`proposed`); a run or an undo is `queued` until the operation
 * queue sends it, `sent` while its answer is not known (a lost one, or Home's own operation interrupted), `running` once
 * the app holds it, and ends `succeeded`, `failed` (the app's run failed), `refused` (never started: the app's code or
 * Home's) or `lost` (Home stopped following it without the app's last word: a run it can no longer read, or one a
 * restore brought back unfinished).
 */
export const RUN_STATES = ['proposed', 'queued', 'sent', 'running', 'succeeded', 'failed', 'refused', 'lost'] as const;
export type RunState = (typeof RUN_STATES)[number];
/** The states a run ends in. */
export const FINAL_STATES: readonly RunState[] = ['succeeded', 'failed', 'refused', 'lost'];
const RUN_STATES_SQL = RUN_STATES.map((state) => `'${state}'`).join(',');

/** The tables (state.ts SCHEMA), created at every start; the backup copies all but ops_tokens (backup.ts EXCLUDED_TABLES). */
export const GUARD_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ops_rounds (
    lease_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    slot INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ended_at INTEGER,
    outcome TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS ops_rounds_by_start ON ops_rounds (started_at)',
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
  `CREATE TABLE IF NOT EXISTS ops_tokens (
    hash TEXT PRIMARY KEY,
    item INTEGER NOT NULL,
    etag TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`,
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

/** The tables a backup leaves out: one-time tokens, never data (a restore must not bring back an unused one). */
export const GUARD_EXCLUDED_TABLES: readonly string[] = ['ops_tokens'];

/**
 * Why the guardrails refused a write, beyond the inbox's own codes (items/machine.ts Refusal, store.ts). None carries a
 * policy value: a cap's refusal names no cap's size, a window's no window.
 */
export type GuardRefusal =
  // The connection or the switches.
  | 'connection_not_allowed'
  | 'agent_off'
  | 'agent_read_only'
  | 'switch_off'
  | 'switch_read_only'
  // The round's lease and a fix run's lock.
  | 'out_of_window'
  | 'lease_held'
  | 'slot_used'
  | 'lease_invalid'
  | 'lease_expired'
  | 'lock_invalid'
  // The operation and its rule.
  | 'op_unknown'
  | 'not_available'
  | 'home_only'
  | 'target_missing'
  | 'no_run'
  | 'owner_question'
  // Counts.
  | 'attempts_exhausted'
  | 'cap_exhausted'
  | 'opposite_op'
  // A run of a timed operation that would end its pause in force sooner (only Home's undo does).
  | 'pause_in_force'
  // A verification before Home read the item's condition again after its run (verify.ts).
  | 'verify_pending'
  // The owner's approval.
  | 'token_invalid'
  | 'token_expired'
  | 'token_used'
  | 'proposal_open'
  | 'verification_missing'
  | 'passkey_required'
  | 'security_home_only'
  // Home's switches and incidents: a switch an open incident keeps down, an incident already cleared.
  | 'incident_open'
  | 'incident_not_found'
  // The owner's commands and request ids.
  | 'not_whitelisted'
  | 'not_yet_available'
  | 'change_not_found'
  | 'request_conflict';

/** Where on Home a request only Home takes is made: a relative path, never a host. */
export const HOME_PATH = '/#/items';
