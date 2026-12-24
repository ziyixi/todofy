/**
 * WatchState's SQLite storage (../../docs/design.md §6): every watch, snapshot, change, host and robots.txt verdict,
 * the daily ledger, the AIP-155 request log, the notification outbox, PreviewWatch's recent fetches and Home's operation
 * runs (op-runs.ts), in the Durable Object's own database. No D1; evidence objects live in R2 (evidence.ts) and the
 * daily backup's copies in their own bucket (backup.ts). Synchronous (the Durable Object's SQL API), so a group of
 * writes in one `transactionSync` is atomic.
 *
 * Every table is bounded: WATCHES_MAX watches; per watch SNAPSHOTS_KEPT snapshots (plus the notified, the pending, the
 * previous check's and the READS_KEPT remembered ones), SUPPRESSED_KEPT suppressed and CHANGES_KEPT changes in all (the oldest acknowledged, then
 * suppressed, then confirmed ones go first; never a pending one or the CONFIRMED_KEPT newest confirmed ones); one row
 * per host and per day; request IDs for a day; URL fetch times for URL_MIN_SPACING_MS; notifications for
 * NOTIFICATIONS_KEPT_MS and at most NOTIFICATIONS_MAX; the Tasks sink's rows (at most 10 a day) for 30 days; the hourly
 * counts (activity.ts) for ACTIVITY_KEPT_MS;
 * operation runs for op-runs.ts's retention, at most MAX_RUNS started and MAX_REFUSED refused ones.
 *
 * Rows read are a budget too (Workers Free: 5,000,000 rows read and 100,000 written a day for the whole account's
 * SQLite Durable Objects, Mail Hero's included; docs/design.md §8). So the bounds are kept where they grow: after an
 * alarm, `pruneWatches` for the watches it checked, every query on an index that bounds what it visits (changes by
 * (watch_id, state, id)); the global tables at most once an hour and every watch once a UTC day (`pruneGlobal`). The
 * store counts what it reads and writes (`meter`): the workerd tests hold each path to a row budget.
 *
 * Nothing here logs. Rows hold the owner's personal data (URLs, page text); they leave the object only through the
 * owner API behind Access.
 */
import { pruneOutbox } from '@ziyixi/notify-kit';
import { OP_RUNS_SCHEMA } from '@ziyixi/ops-kit';
import { MeteredStore, type SqlValue as Value } from '@ziyixi/worker-kit/store';
import {
  ACTIVITY_KEPT_MS,
  CHANGES_KEPT,
  CONFIRMED_KEPT,
  DAY,
  HOUR,
  NOTIFICATIONS_KEPT_MS,
  NOTIFICATIONS_MAX,
  PREVIEW_CACHE_MS,
  REQUEST_ID_TTL_MS,
  SNAPSHOTS_KEPT,
  SUPPRESSED_KEPT,
  URL_MIN_SPACING_MS,
} from './limits.ts';

/**
 * Bump with every schema change; `migrate` runs the steps above the stored version. 8: the hourly counts `check_hours`
 * and `watch_hours` (activity.ts). 9: the reads a judged page is compared with (`watches.reads`, reads.ts), its one early
 * reread (`watches.reread`), and a small change's reason and repeats (`changes.small_reason`, `changes.repeats`).
 * 10: where a watched block is now and how it is read (`blocks`, block-read.ts), CapturePage's recent pictures
 * (`captures`), and the URL's request before the last one (`url_fetches.prev_at`).
 */
export const SCHEMA_VERSION = 10;

const SCHEMA_V1 = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // The owner's settings (`settings`, wire JSON of the Watch fields the owner sets) and the scheduler's state.
  `CREATE TABLE IF NOT EXISTS watches (
    id TEXT PRIMARY KEY,
    settings TEXT NOT NULL,
    host TEXT NOT NULL,
    read_hash TEXT NOT NULL,
    check_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'broken')),
    pause_reason TEXT CHECK (pause_reason IN ('owner', 'broken_too_long')),
    etag TEXT NOT NULL,
    create_time INTEGER NOT NULL,
    update_time INTEGER NOT NULL,
    shadow_end INTEGER,
    next_check_at INTEGER,
    check_requested INTEGER NOT NULL DEFAULT 0,
    last_fetch_at INTEGER,
    last_check_at INTEGER,
    last_success_at INTEGER,
    last_outcome TEXT,
    last_failure TEXT,
    last_http_status INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    failure_start INTEGER,
    masked_count INTEGER NOT NULL DEFAULT 0,
    http_etag TEXT,
    http_last_modified TEXT,
    raw_sha TEXT,
    raw_check_hash TEXT,
    seen_sha TEXT,
    seen_check_hash TEXT,
    seen_snapshot_id INTEGER,
    baseline_id INTEGER,
    baseline_read_hash TEXT,
    pending_change TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS watches_due ON watches (next_check_at)`,
  // A snapshot: one Content (content.ts), gzipped JSON of at most SNAPSHOT_MAX_GZIP bytes.
  `CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    watch_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sha TEXT NOT NULL,
    line_count INTEGER NOT NULL,
    body BLOB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS snapshots_watch ON snapshots (watch_id, id)`,
  `CREATE TABLE IF NOT EXISTS changes (
    id TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'suppressed', 'acknowledged')),
    suppression TEXT CHECK (suppression IN ('BELOW_THRESHOLD', 'TRIGGER_NOT_MET', 'FLICKER')),
    shadow INTEGER NOT NULL DEFAULT 0,
    classifier TEXT NOT NULL DEFAULT 'RULE',
    trigger_kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    added INTEGER NOT NULL,
    removed INTEGER NOT NULL,
    diff TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    reverted INTEGER NOT NULL DEFAULT 0,
    previous_value TEXT NOT NULL DEFAULT '',
    current_value TEXT NOT NULL DEFAULT '',
    detect_time INTEGER NOT NULL,
    resolve_time INTEGER,
    ack_time INTEGER,
    snapshot_id INTEGER,
    before_snapshot_id INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS changes_watch ON changes (watch_id, id)`,
  `CREATE INDEX IF NOT EXISTS changes_state ON changes (state, id)`,
  // Etiquette per host: the next page request's earliest start and the site's backoff.
  `CREATE TABLE IF NOT EXISTS hosts (host TEXT PRIMARY KEY, next_at INTEGER NOT NULL, backoff_until INTEGER, backoff_level INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS robots (host TEXT PRIMARY KEY, verdict TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  // One row per UTC day: external requests, and the browser ledger.
  `CREATE TABLE IF NOT EXISTS ledger (day TEXT PRIMARY KEY, fetches INTEGER NOT NULL DEFAULT 0, browser_ms INTEGER NOT NULL DEFAULT 0, browser_exhausted INTEGER NOT NULL DEFAULT 0)`,
  // PreviewWatch's recent fetches (preview.ts PreviewCache): a few rows of minutes; the body gzipped.
  `CREATE TABLE IF NOT EXISTS previews (key TEXT PRIMARY KEY, at INTEGER NOT NULL, meta TEXT NOT NULL, body BLOB)`,
  `CREATE TABLE IF NOT EXISTS requests (request_id TEXT PRIMARY KEY, rpc TEXT NOT NULL, resource TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL)`,
  // The outbox later steps deliver from (notify.ts): IDs, kinds and policies only.
  `CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('change_confirmed', 'watch_broken', 'watch_paused')),
    watch_id TEXT NOT NULL,
    change_id TEXT,
    policy TEXT NOT NULL CHECK (policy IN ('digest', 'urgent')),
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  )`,
];

const SCHEMA_V2 = [
  // Every per-watch query on changes filters by state: without this index SQLite picks changes_state and visits the
  // rows of every watch (a prune of all watches read ~318,000 rows).
  `CREATE INDEX IF NOT EXISTS changes_watch_state ON changes (watch_id, state, id)`,
  // When each URL was last requested (a check or a preview): the same URL is never fetched again within
  // URL_MIN_SPACING_MS, whoever asks.
  `CREATE TABLE IF NOT EXISTS url_fetches (url TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
];

const SCHEMA_V3 = [
  // The undelivered events, by policy (notify.ts pendingEvents and the urgent check of every alarm): a partial index
  // holds only what waits, so an idle alarm reads nothing of the delivered history.
  `CREATE INDEX IF NOT EXISTS notifications_pending ON notifications (policy, id) WHERE delivered_at IS NULL`,
  // The sink's own inbox (tasks.ts; Todofy's task intents, todofy.ts, until 2026-10-21): each request frozen with the
  // events it took over, until its task exists. `state`: open (not created yet: sent again), then recorded (Tasks
  // created it), refused, expired or superseded (an open row surely never created, folded into a later digest, or
  // settled unsent by a restore: code `restored`, restore.ts); held
  // was Todofy's (recorded, its tasks not all created) and is written no more. `payload` is the request's wire JSON
  // (the owner's watch names, never page text or a watched URL) and `event_ids` the outbox rows it took (IDs only),
  // both kept while open and cleared at the end; `known_unrecorded` is 1 while every answer said nothing was created (0
  // after a lost answer); `recorded_at` is when it was created (the daily budget counts by that day). The row (ID,
  // kind, day, state, code) is kept 30 days (@ziyixi/notify-kit, whose OUTBOX_SCHEMA is this table for new apps).
  `CREATE TABLE IF NOT EXISTS intents (
    intent_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('digest', 'urgent')),
    day TEXT NOT NULL,
    payload TEXT NOT NULL,
    events INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'held', 'recorded', 'refused', 'expired', 'superseded')),
    event_ids TEXT NOT NULL DEFAULT '[]',
    known_unrecorded INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    last_code TEXT,
    recorded_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // The due work (state, next_at), what ended in a window (state, updated_at: ops-v1), what was created today.
  `CREATE INDEX IF NOT EXISTS intents_state ON intents (state, next_at)`,
  `CREATE INDEX IF NOT EXISTS intents_settled ON intents (state, updated_at)`,
  `CREATE INDEX IF NOT EXISTS intents_recorded ON intents (recorded_at) WHERE recorded_at IS NOT NULL`,
];

const SCHEMA_V4 = {
  before_context: "TEXT NOT NULL DEFAULT '[]'",
  after_context: "TEXT NOT NULL DEFAULT '[]'",
  context_available: 'INTEGER NOT NULL DEFAULT 0',
  context_truncated: 'INTEGER NOT NULL DEFAULT 0',
};

const SCHEMA_V8 = [
  `CREATE TABLE IF NOT EXISTS check_hours (
    hour INTEGER NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('http', 'browser', 'api')),
    checks INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    answers INTEGER NOT NULL DEFAULT 0,
    answer_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, method)
  )`,
  `CREATE TABLE IF NOT EXISTS watch_hours (
    hour INTEGER NOT NULL,
    watch_id TEXT NOT NULL,
    confirmed INTEGER NOT NULL DEFAULT 0,
    suppressed INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    broken INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, watch_id)
  )`,
  // The changes still kept are the first counts; an hour counted already (a rollback, then this upgrade again) stays.
  `INSERT OR IGNORE INTO watch_hours (hour, watch_id, confirmed, suppressed)
    SELECT detect_time / ${String(HOUR)}, watch_id, sum(state <> 'suppressed'), sum(state = 'suppressed')
    FROM changes WHERE state <> 'pending' GROUP BY 1, 2`,
];

/** Additive, so an older Worker still runs on the rows (a rollback). */
const SCHEMA_V9 = {
  watches: { reads: 'TEXT', reread: 'INTEGER NOT NULL DEFAULT 0' },
  changes: { small_reason: 'TEXT', repeats: 'INTEGER NOT NULL DEFAULT 0' },
};

const SCHEMA_V10 = [
  // A block watch's block as last found, good while `read_hash` is the watch's: its selector and fingerprint (page-types.ts,
  // JSON); `via`: how it is read; `look_at`: from then on the browser looks for it again (block-read.ts).
  `CREATE TABLE IF NOT EXISTS blocks (
    watch_id TEXT PRIMARY KEY,
    read_hash TEXT NOT NULL,
    selector TEXT NOT NULL,
    print TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('http', 'browser')),
    look_at INTEGER NOT NULL
  )`,
  // CapturePage's recent pictures (capture.ts): a few rows of minutes; the blocks gzipped.
  `CREATE TABLE IF NOT EXISTS captures (key TEXT PRIMARY KEY, at INTEGER NOT NULL, meta TEXT NOT NULL, blocks BLOB, jpeg BLOB)`,
];

export interface WatchEventRow extends Record<string, SqlStorageValue> {
  id: number;
  kind: 'change_confirmed' | 'watch_broken' | 'watch_paused';
  watch_id: string;
  created_at: number;
  evidence_only?: number;
  before_evidence?: string;
  after_evidence?: string;
}

/** The global tables are pruned at most this often (meta `pruned_at`). */
export const PRUNE_GLOBAL_EVERY_MS = HOUR;

export type WatchStateName = 'active' | 'paused' | 'broken';
export type ChangeStateName = 'pending' | 'confirmed' | 'suppressed' | 'acknowledged';

export interface WatchRow {
  id: string;
  settings: string;
  host: string;
  read_hash: string;
  check_hash: string;
  state: WatchStateName;
  pause_reason: 'owner' | 'broken_too_long' | null;
  etag: string;
  create_time: number;
  update_time: number;
  shadow_end: number | null;
  next_check_at: number | null;
  check_requested: number;
  last_fetch_at: number | null;
  last_check_at: number | null;
  last_success_at: number | null;
  last_outcome: string | null;
  last_failure: string | null;
  last_http_status: number;
  failures: number;
  failure_start: number | null;
  masked_count: number;
  http_etag: string | null;
  http_last_modified: string | null;
  raw_sha: string | null;
  raw_check_hash: string | null;
  seen_sha: string | null;
  seen_check_hash: string | null;
  /** The previous check's text (the start of a typed trigger's edge). */
  seen_snapshot_id: number | null;
  baseline_id: number | null;
  baseline_read_hash: string | null;
  pending_change: string | null;
  /** The snapshots of the reads since the last report, a JSON list (reads.ts); null: only the notified state. */
  reads: string | null;
  /** 1: the next request may come REREAD_SPACING_MS after the last one instead of URL_MIN_SPACING_MS. */
  reread: number;
  /** Reading refs attached to this check in memory, never written to watches. */
  evidence_before?: string;
  evidence_after?: string;
}

/** Which changes to read, newest first; what is left out does not narrow them. */
export interface ChangeQuery {
  readonly watchId?: string | undefined;
  readonly states?: readonly ChangeStateName[] | undefined;
  /** IDs in [from, before): an ID starts with its time (ids.ts changeIdAt). */
  readonly from?: string | undefined;
  readonly before?: string | undefined;
  /** Decided no later than this. */
  readonly resolvedBy?: number | undefined;
  readonly limit: number;
}

/** What names a change. */
export interface ChangeKey {
  readonly watch_id: string;
  readonly id: string;
}

export interface ChangeRow {
  id: string;
  watch_id: string;
  state: ChangeStateName;
  suppression: 'BELOW_THRESHOLD' | 'TRIGGER_NOT_MET' | 'FLICKER' | null;
  /** Why a judged page's change was small (real-change.ts SmallReason); its `suppression` is then BELOW_THRESHOLD. */
  small_reason: string | null;
  /** How many more times within its day the page changed by itself like this. */
  repeats: number;
  shadow: number;
  classifier: string;
  trigger_kind: string;
  summary: string;
  added: number;
  removed: number;
  diff: string;
  truncated: number;
  reverted: number;
  previous_value: string;
  current_value: string;
  detect_time: number;
  resolve_time: number | null;
  ack_time: number | null;
  snapshot_id: number | null;
  /** A pending change: the text before it (its edge's start, for a third version). */
  before_snapshot_id: number | null;
  attempts: number;
  before_evidence?: string;
  after_evidence?: string;
  before_context: string;
  after_context: string;
  context_available: number;
  context_truncated: number;
}

export interface SnapshotRow {
  id: number;
  watch_id: string;
  created_at: number;
  sha: string;
  line_count: number;
  body: ArrayBuffer;
  evidence_ref?: string;
}

/** How a watched block is read: see `blocks` in the schema. */
export interface BlockRow {
  watch_id: string;
  read_hash: string;
  selector: string;
  print: string;
  via: 'http' | 'browser';
  look_at: number;
}

export interface HostRow {
  host: string;
  next_at: number;
  backoff_until: number | null;
  backoff_level: number;
}

export interface LedgerRow {
  day: string;
  fetches: number;
  browser_ms: number;
  browser_exhausted: number;
}

export type { RowMeter } from '@ziyixi/worker-kit/store';

/** The page of changes `query` asks for, as SQL after the columns. */
function newest({ watchId, states, from, before, resolvedBy, limit }: ChangeQuery): { sql: string; values: Value[] } {
  // Several states are read on the walk by ID (the `+` keeps the index by state out of it): newest first without
  // sorting, and no further than the page's last row.
  const place = states === undefined ? '' : states.map(() => '?').join(', ');
  const bounds: readonly (readonly [sql: string, values: readonly Value[] | undefined])[] = [
    ['watch_id = ?', watchId === undefined ? undefined : [watchId]],
    [states?.length === 1 ? 'state = ?' : `+state IN (${place})`, states],
    ['id >= ?', from === undefined ? undefined : [from]],
    ['id < ?', before === undefined ? undefined : [before]],
    ['resolve_time <= ?', resolvedBy === undefined ? undefined : [resolvedBy]],
  ];
  const used = bounds.filter(([, values]) => values !== undefined);
  const clause = used.length === 0 ? '' : `WHERE ${used.map(([sql]) => sql).join(' AND ')}`;
  return {
    sql: `FROM changes ${clause} ORDER BY id DESC LIMIT ?`,
    values: [...used.flatMap(([, values]) => values ?? []), limit],
  };
}

/** WatchState's store on worker-kit's MeteredStore (the row meter, meta and the request log; no recent errors). */
export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    super(sql, { requestTtlMs: REQUEST_ID_TTL_MS });
  }

  /** Creates or upgrades the schema (in the constructor's blockConcurrencyWhile). */
  migrate(): void {
    const version = this.version();
    if (version < 1) for (const statement of SCHEMA_V1) this.sql.exec(statement);
    if (version < 2) for (const statement of SCHEMA_V2) this.sql.exec(statement);
    if (version < 3) for (const statement of SCHEMA_V3) this.sql.exec(statement);
    if (version < 4) this.addColumns('changes', SCHEMA_V4);
    if (version < 5) {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS evidence_snapshots (
        id TEXT PRIMARY KEY, watch_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        sha TEXT NOT NULL, object_key TEXT NOT NULL, image_key TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0)`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS evidence_watch ON evidence_snapshots(watch_id, id)`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS evidence_images ON evidence_snapshots(image_key)`);
      this.sql.exec(`CREATE INDEX IF NOT EXISTS evidence_incomplete ON evidence_snapshots(id) WHERE ready=0`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS evidence_deletions (key TEXT PRIMARY KEY)`);
      for (const [table, declarations] of Object.entries({
        notifications: {
          evidence_only: 'INTEGER NOT NULL DEFAULT 0',
          before_evidence: "TEXT NOT NULL DEFAULT ''",
          after_evidence: "TEXT NOT NULL DEFAULT ''",
        },
        changes: { before_evidence: "TEXT NOT NULL DEFAULT ''", after_evidence: "TEXT NOT NULL DEFAULT ''" },
        snapshots: { evidence_ref: "TEXT NOT NULL DEFAULT ''" },
      }))
        this.addColumns(table, declarations);
    }
    // The ops.catalog.v1 run ledger (op-runs.ts): codes, times and counts only.
    if (version < 7) for (const statement of OP_RUNS_SCHEMA) this.sql.exec(statement);
    if (version < 8) for (const statement of SCHEMA_V8) this.sql.exec(statement);
    if (version < 9) {
      for (const [table, declarations] of Object.entries(SCHEMA_V9)) this.addColumns(table, declarations);
      // What the same bytes read as changed with this version (long lines are kept whole, a feed's keys unmasked): every
      // page is read in full once.
      this.sql.exec(
        `UPDATE watches SET raw_sha = NULL, raw_check_hash = NULL, http_etag = NULL, http_last_modified = NULL`,
      );
    }
    if (version < 10) {
      for (const statement of SCHEMA_V10) this.sql.exec(statement);
      this.addColumns('url_fetches', { prev_at: 'INTEGER' });
    }
    if (version < SCHEMA_VERSION)
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`, String(SCHEMA_VERSION));
  }

  /** Adds the columns a table lacks: an older binary can lower the version marker (a rollback) and leave them in place. */
  private addColumns(table: string, declarations: Readonly<Record<string, string>>): void {
    const columns = new Set(
      this.sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map((row) => row.name),
    );
    for (const [name, declaration] of Object.entries(declarations))
      if (!columns.has(name)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
  }

  private version(): number {
    const exists =
      this.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).toArray().length > 0;
    if (!exists) return 0;
    const row = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = 'schema_version'`).toArray()[0];
    return row === undefined ? 0 : Number(row.value);
  }

  // ---- watches -------------------------------------------------------------------------------------------------------

  watch(id: string): WatchRow | undefined {
    return this.one<WatchRow & Record<string, SqlStorageValue>>(`SELECT * FROM watches WHERE id = ?`, id);
  }

  watches(): WatchRow[] {
    return this.all<WatchRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM watches ORDER BY create_time DESC, id DESC`,
    );
  }

  watchCount(): number {
    return this.one<{ n: number }>(`SELECT count(*) AS n FROM watches`)?.n ?? 0;
  }

  /**
   * Watches due at `now`: active or broken ones, and paused ones the owner asked to check, earliest first. `requested`:
   * only those the owner asked to check (pause_checks holds every other check, op-runs.ts).
   */
  dueWatches(now: number, limit: number, stretch: number | null = null, requested = false): WatchRow[] {
    if (requested) {
      return this.all<WatchRow & Record<string, SqlStorageValue>>(
        `SELECT * FROM watches WHERE next_check_at IS NOT NULL AND next_check_at <= ? AND check_requested = 1 ORDER BY next_check_at, id LIMIT ?`,
        now,
        limit,
      );
    }
    if (stretch === null) {
      return this.all<WatchRow & Record<string, SqlStorageValue>>(
        `SELECT * FROM watches WHERE next_check_at IS NOT NULL AND next_check_at <= ? AND (state != 'paused' OR check_requested = 1) ORDER BY next_check_at, id LIMIT ?`,
        now,
        limit,
      );
    }
    // A shed (ops-status.ts): an owner's check and a pending change's confirmation as usual, a scheduled check only once
    // the watch's last check is `stretch` old.
    return this.all<WatchRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM watches WHERE next_check_at IS NOT NULL AND next_check_at <= ? AND (state != 'paused' OR check_requested = 1)
       AND (check_requested = 1 OR pending_change IS NOT NULL OR coalesce(last_check_at, 0) <= ?) ORDER BY next_check_at, id LIMIT ?`,
      now,
      now - stretch,
      limit,
    );
  }

  /** The earliest scheduled check of any watch that will be checked (under a shed's `stretch` or `requested` only, as
   * dueWatches), or null. */
  nextDue(stretch: number | null = null, requested = false): number | null {
    if (requested) {
      return (
        this.one<{ at: number | null }>(
          `SELECT min(next_check_at) AS at FROM watches WHERE next_check_at IS NOT NULL AND check_requested = 1`,
        )?.at ?? null
      );
    }
    if (stretch === null) {
      return (
        this.one<{ at: number | null }>(
          `SELECT min(next_check_at) AS at FROM watches WHERE next_check_at IS NOT NULL AND (state != 'paused' OR check_requested = 1)`,
        )?.at ?? null
      );
    }
    return (
      this.one<{ at: number | null }>(
        `SELECT min(CASE WHEN check_requested = 1 OR pending_change IS NOT NULL THEN next_check_at ELSE max(next_check_at, coalesce(last_check_at, 0) + ?) END) AS at
         FROM watches WHERE next_check_at IS NOT NULL AND (state != 'paused' OR check_requested = 1)`,
        stretch,
      )?.at ?? null
    );
  }

  insertWatch(row: WatchRow): void {
    const names = Object.keys(row);
    this.run(
      `INSERT INTO watches (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      ...names.map((name) => (row as unknown as Record<string, Value>)[name] ?? null),
    );
  }

  /** Writes the given columns of a watch. */
  updateWatch(id: string, fields: Partial<Omit<WatchRow, 'id'>>): void {
    const names = Object.keys(fields);
    if (names.length === 0) return;
    this.run(
      `UPDATE watches SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE id = ?`,
      ...names.map((name) => (fields as Record<string, Value>)[name] ?? null),
      id,
    );
  }

  deleteWatch(id: string): void {
    this.run(
      `INSERT OR IGNORE INTO evidence_deletions SELECT object_key FROM evidence_snapshots WHERE watch_id = ?`,
      id,
    );
    this.run(
      `INSERT OR IGNORE INTO evidence_deletions SELECT image_key FROM evidence_snapshots WHERE watch_id = ? AND image_key != ''`,
      id,
    );
    this.run(`DELETE FROM evidence_snapshots WHERE watch_id = ?`, id);
    this.run(`DELETE FROM watches WHERE id = ?`, id);
    this.run(`DELETE FROM snapshots WHERE watch_id = ?`, id);
    this.run(`DELETE FROM changes WHERE watch_id = ?`, id);
    this.run(`DELETE FROM notifications WHERE watch_id = ?`, id);
    this.run(`DELETE FROM watch_hours WHERE watch_id = ?`, id);
    this.run(`DELETE FROM blocks WHERE watch_id = ?`, id);
  }

  // ---- blocks --------------------------------------------------------------------------------------------------------

  /** Where a block watch's block is, or undefined when what is read changed since it was found. */
  block({ id, read_hash: readHash }: Pick<WatchRow, 'id' | 'read_hash'>): BlockRow | undefined {
    return this.one<BlockRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM blocks WHERE watch_id = ? AND read_hash = ?`,
      id,
      readHash,
    );
  }

  putBlock(row: BlockRow): void {
    this.run(
      `INSERT OR REPLACE INTO blocks (watch_id, read_hash, selector, print, via, look_at) VALUES (?, ?, ?, ?, ?, ?)`,
      row.watch_id,
      row.read_hash,
      row.selector,
      row.print,
      row.via,
      row.look_at,
    );
  }

  // ---- snapshots ---------------------------------------------------------------------------------------------------

  insertSnapshot(
    watchId: string,
    now: number,
    sha: string,
    encoded: { readonly bytes: Uint8Array; readonly lines: number },
    evidenceRef = '',
  ): number {
    this.run(
      `INSERT INTO snapshots (watch_id, created_at, sha, line_count, body, evidence_ref) VALUES (?, ?, ?, ?, ?, ?)`,
      watchId,
      now,
      sha,
      encoded.lines,
      encoded.bytes.slice().buffer,
      evidenceRef,
    );
    return this.one<{ id: number }>(`SELECT last_insert_rowid() AS id`)?.id ?? 0;
  }

  snapshot(id: number): SnapshotRow | undefined {
    return this.one<SnapshotRow & Record<string, SqlStorageValue>>(`SELECT * FROM snapshots WHERE id = ?`, id);
  }

  // ---- changes -----------------------------------------------------------------------------------------------------

  change(watchId: string, id: string): ChangeRow | undefined {
    return this.one<ChangeRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM changes WHERE watch_id = ? AND id = ?`,
      watchId,
      id,
    );
  }

  insertChange(row: ChangeRow): void {
    const names = Object.keys(row);
    this.run(
      `INSERT INTO changes (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      ...names.map((name) => (row as unknown as Record<string, Value>)[name] ?? null),
    );
  }

  updateChange(id: string, fields: Partial<Omit<ChangeRow, 'id' | 'watch_id'>>): void {
    const names = Object.keys(fields);
    if (names.length === 0) return;
    this.run(
      `UPDATE changes SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE id = ?`,
      ...names.map((name) => (fields as Record<string, Value>)[name] ?? null),
      id,
    );
  }

  deleteChange(id: string): void {
    this.run(`DELETE FROM changes WHERE id = ?`, id);
  }

  /** How many changes of a watch were told since the change ID `from`, counted up to `limit`. */
  toldSince(watchId: string, from: string, limit: number): number {
    let count = 0;
    for (const state of ['confirmed', 'acknowledged'])
      count +=
        this.one<{ n: number }>(
          `SELECT count(*) AS n FROM (SELECT 1 FROM changes WHERE watch_id = ? AND state = ? AND id >= ? LIMIT ?)`,
          watchId,
          state,
          from,
          limit,
        )?.n ?? 0;
    return count;
  }

  /** A page of changes, newest first. */
  changes(query: ChangeQuery): ChangeRow[] {
    const { sql, values } = newest(query);
    return this.all<ChangeRow & Record<string, SqlStorageValue>>(`SELECT * ${sql}`, ...values);
  }

  /** Marks the changes nobody read yet of a page of them as read, and names those, newest first. */
  acknowledge(query: Omit<ChangeQuery, 'states'>, now: number): ChangeKey[] {
    const { sql, values } = newest({ ...query, states: ['confirmed'] });
    return this.all<ChangeKey & Record<string, SqlStorageValue>>(
      `UPDATE changes SET state = 'acknowledged', ack_time = ? WHERE id IN (SELECT id ${sql}) RETURNING watch_id, id`,
      now,
      ...values,
    ).sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  /** Makes a read change new again; false when it is gone or was not read. */
  unacknowledge({ watch_id, id }: ChangeKey): boolean {
    return (
      this.run(
        `UPDATE changes SET state = 'confirmed', ack_time = NULL WHERE watch_id = ? AND id = ? AND state = 'acknowledged'`,
        watch_id,
        id,
      ) > 0
    );
  }

  /**
   * Counts of the open changes by state (pending, confirmed, suppressed) over every watch. Acknowledged ones, the
   * largest group, are not counted: nothing shows that count, and an index count still reads each row it counts.
   */
  openCounts(): Record<Exclude<ChangeStateName, 'acknowledged'>, number> {
    const out = { pending: 0, confirmed: 0, suppressed: 0 };
    for (const state of ['pending', 'confirmed', 'suppressed'] as const)
      out[state] = this.one<{ n: number }>(`SELECT count(*) AS n FROM changes WHERE state = ?`, state)?.n ?? 0;
    return out;
  }

  /** Confirmed changes per watch (Watch.new_change_count). */
  newCounts(): Map<string, number> {
    return new Map(
      this.all<{ watch_id: string; n: number }>(
        `SELECT watch_id, count(*) AS n FROM changes WHERE state = 'confirmed' GROUP BY watch_id`,
      ).map((row) => [row.watch_id, row.n]),
    );
  }

  // ---- hosts and robots --------------------------------------------------------------------------------------------

  host(host: string): HostRow | undefined {
    return this.one<HostRow & Record<string, SqlStorageValue>>(`SELECT * FROM hosts WHERE host = ?`, host);
  }

  putHost(row: HostRow): void {
    this.run(
      `INSERT INTO hosts (host, next_at, backoff_until, backoff_level) VALUES (?, ?, ?, ?)
       ON CONFLICT (host) DO UPDATE SET next_at = excluded.next_at, backoff_until = excluded.backoff_until, backoff_level = excluded.backoff_level`,
      row.host,
      row.next_at,
      row.backoff_until,
      row.backoff_level,
    );
  }

  robots(host: string, now: number): string | null {
    return (
      this.one<{ verdict: string }>(`SELECT verdict FROM robots WHERE host = ? AND expires_at > ?`, host, now)
        ?.verdict ?? null
    );
  }

  putRobots(host: string, verdict: string, expiresAt: number): void {
    this.run(
      `INSERT INTO robots (host, verdict, expires_at) VALUES (?, ?, ?) ON CONFLICT (host) DO UPDATE SET verdict = excluded.verdict, expires_at = excluded.expires_at`,
      host,
      verdict,
      expiresAt,
    );
  }

  // ---- URL fetch times ---------------------------------------------------------------------------------------------

  /** When `url` was last requested (a check or a preview), if within URL_MIN_SPACING_MS of `now`. */
  urlFetchedAt(url: string, now: number): number | null {
    return (
      this.one<{ at: number }>(`SELECT at FROM url_fetches WHERE url = ? AND at > ?`, url, now - URL_MIN_SPACING_MS)
        ?.at ?? null
    );
  }

  /**
   * When `url` may be requested again at the soonest, whoever asks: `spacing` after its last request, and always
   * URL_MIN_SPACING_MS after the one before it, so that no two early rereads follow each other. Null: at once.
   */
  urlNextAt(url: string, now: number, spacing: number): number | null {
    const row = this.one<{ at: number; prev_at: number | null }>(
      `SELECT at, prev_at FROM url_fetches WHERE url = ? AND at > ?`,
      url,
      now - URL_MIN_SPACING_MS,
    );
    return row === undefined ? null : Math.max(row.at + spacing, (row.prev_at ?? 0) + URL_MIN_SPACING_MS);
  }

  putUrlFetch(url: string, at: number): void {
    this.run(
      `INSERT INTO url_fetches (url, at) VALUES (?, ?)
       ON CONFLICT (url) DO UPDATE SET prev_at = min(at, excluded.at), at = max(at, excluded.at)`,
      url,
      at,
    );
  }

  // ---- the ledger ----------------------------------------------------------------------------------------------------

  ledger(day: string): LedgerRow {
    return (
      this.one<LedgerRow & Record<string, SqlStorageValue>>(`SELECT * FROM ledger WHERE day = ?`, day) ?? {
        day,
        fetches: 0,
        browser_ms: 0,
        browser_exhausted: 0,
      }
    );
  }

  addLedger(day: string, fetches: number, browserMs = 0, exhausted = false): void {
    if (fetches === 0 && browserMs === 0 && !exhausted) return;
    this.run(
      `INSERT INTO ledger (day, fetches, browser_ms, browser_exhausted) VALUES (?, ?, ?, ?)
       ON CONFLICT (day) DO UPDATE SET fetches = fetches + excluded.fetches, browser_ms = browser_ms + excluded.browser_ms,
         browser_exhausted = max(browser_exhausted, excluded.browser_exhausted)`,
      day,
      fetches,
      browserMs,
      exhausted ? 1 : 0,
    );
  }

  // ---- notifications -------------------------------------------------------------------------------------------------

  enqueue(
    kind: 'change_confirmed' | 'watch_broken' | 'watch_paused',
    watchId: string,
    changeId: string | null,
    policy: 'digest' | 'urgent' | 'none',
    now: number,
  ): void {
    // NONE needs no Tasks delivery. Settle that delivery at creation, retaining the same immutable event for polling.
    this.run(
      `INSERT INTO notifications (kind, watch_id, change_id, policy, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)`,
      kind,
      watchId,
      changeId,
      policy === 'none' ? 'digest' : policy,
      now,
      policy === 'none' ? now : null,
    );
  }

  /** sqlite_sequence retains the head even when every notification was deleted. */
  eventHead(): number {
    return this.one<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'notifications'`)?.seq ?? 0;
  }

  /** Highest expired sequence. Pre-upgrade retention may already have removed an initial prefix. */
  eventFloor(): number {
    const saved = this.getMeta('watch_events_floor');
    if (saved !== null) return Number(saved);
    const first = this.one<{ id: number }>(`SELECT id FROM notifications ORDER BY id LIMIT 1`);
    return first === undefined ? this.eventHead() : first.id - 1;
  }

  /** The private feed: evidence changes and health transitions (the ordinary outbox's confirmations are Tasks'). */
  watchEvents(after: number, limit: number): WatchEventRow[] {
    return this.all<WatchEventRow>(
      `SELECT id, kind, watch_id, created_at, evidence_only, before_evidence, after_evidence
      FROM notifications WHERE id > ? AND (evidence_only = 1 OR kind IN ('watch_broken','watch_paused')) ORDER BY id LIMIT ?`,
      after,
      limit,
    );
  }

  enqueueEvidence(watchId: string, before: string, after: string, now: number): void {
    this.run(
      `INSERT INTO notifications (kind, watch_id, policy, created_at, delivered_at, evidence_only, before_evidence, after_evidence)
      VALUES ('change_confirmed', ?, 'digest', ?, ?, 1, ?, ?)`,
      watchId,
      now,
      now,
      before,
      after,
    );
  }

  // ---- bounds --------------------------------------------------------------------------------------------------------

  /**
   * The global tables within their bounds, at most once per PRUNE_GLOBAL_EVERY_MS, and every watch's bounds once per
   * UTC day (a watch's rows grow only when it is checked, and `pruneWatches` follows every check), unless `deferSweep`
   * (a shed: the sweep waits for its end). Returns rows deleted.
   */
  pruneGlobal(now: number, deferSweep = false): number {
    const last = Number(this.getMeta('pruned_at') ?? '0');
    if (now - last < PRUNE_GLOBAL_EVERY_MS && now >= last) return 0;
    let deleted = 0;
    deleted += this.run(`DELETE FROM requests WHERE at <= ?`, now - REQUEST_ID_TTL_MS);
    deleted += this.run(`DELETE FROM robots WHERE expires_at <= ?`, now);
    deleted += this.run(`DELETE FROM previews WHERE at <= ?`, now - PREVIEW_CACHE_MS);
    deleted += this.run(`DELETE FROM captures WHERE at <= ?`, now - PREVIEW_CACHE_MS);
    deleted += this.run(`DELETE FROM url_fetches WHERE at <= ?`, now - URL_MIN_SPACING_MS);
    deleted += this.run(`DELETE FROM ledger WHERE day < ?`, new Date(now - 8 * DAY).toISOString().slice(0, 10));
    const expired =
      this.one<{ id: number | null }>(
        `SELECT max(id) AS id FROM notifications WHERE created_at <= ?`,
        now - NOTIFICATIONS_KEPT_MS,
      )?.id ?? 0;
    const cut =
      this.one<{ id: number }>(`SELECT id FROM notifications ORDER BY id DESC LIMIT 1 OFFSET ?`, NOTIFICATIONS_MAX)
        ?.id ?? 0;
    const floor = Math.max(expired, cut);
    if (floor > 0) {
      // Feed positions expire even while an older outbox row still waits for the Tasks handoff.
      this.setMeta('watch_events_floor', String(Math.max(floor, this.eventFloor())));
      deleted += this.run(`DELETE FROM notifications WHERE id <= ? AND delivered_at IS NOT NULL`, floor);
    }
    const oldestHour = Math.floor((now - ACTIVITY_KEPT_MS) / HOUR);
    deleted += this.run(`DELETE FROM check_hours WHERE hour < ?`, oldestHour);
    deleted += this.run(`DELETE FROM watch_hours WHERE hour < ?`, oldestHour);
    deleted += pruneOutbox(this, now);
    deleted += this.run(
      `DELETE FROM hosts WHERE host NOT IN (SELECT host FROM watches) AND next_at <= ? AND coalesce(backoff_until, 0) <= ?`,
      now,
      now,
    );
    const day = new Date(now).toISOString().slice(0, 10);
    if (!deferSweep && this.getMeta('swept_day') !== day) {
      deleted += this.pruneWatches(this.all<{ id: string }>(`SELECT id FROM watches`).map((row) => row.id));
      this.setMeta('swept_day', day);
    }
    this.setMeta('pruned_at', String(now));
    return deleted;
  }

  /** The bounds of the given watches (those an alarm checked). Returns rows deleted. */
  pruneWatches(ids: Iterable<string>): number {
    let deleted = 0;
    for (const id of new Set(ids)) deleted += this.pruneWatch(id);
    return deleted;
  }

  /**
   * A watch's snapshots and changes within their bounds; the notified, pending, previous and remembered snapshots are
   * always kept.
   * Every query reads one watch's rows through an index (changes_watch_state, snapshots_watch).
   */
  pruneWatch(id: string): number {
    let deleted = 0;
    // The suppressed ones beyond the SUPPRESSED_KEPT newest.
    const suppressedCut = this.one<{ id: string }>(
      `SELECT id FROM changes WHERE watch_id = ? AND state = 'suppressed' ORDER BY id DESC LIMIT 1 OFFSET ?`,
      id,
      SUPPRESSED_KEPT,
    );
    if (suppressedCut !== undefined)
      deleted += this.run(
        `DELETE FROM changes WHERE watch_id = ? AND state = 'suppressed' AND id <= ?`,
        id,
        suppressedCut.id,
      );
    // Over CHANGES_KEPT in all: the oldest acknowledged ones go first, then suppressed, then confirmed ones beyond the
    // CONFIRMED_KEPT newest (a change the owner never read is dropped only when it is that old); never a pending one.
    let excess =
      (this.one<{ n: number }>(`SELECT count(*) AS n FROM changes WHERE watch_id = ?`, id)?.n ?? 0) - CHANGES_KEPT;
    for (const state of ['acknowledged', 'suppressed'] as const) {
      if (excess <= 0) break;
      const removed = this.run(
        `DELETE FROM changes WHERE id IN (SELECT id FROM changes WHERE watch_id = ? AND state = ? ORDER BY id LIMIT ?)`,
        id,
        state,
        excess,
      );
      deleted += removed;
      excess -= removed;
    }
    if (excess > 0) {
      const keptFrom = this.one<{ id: string }>(
        `SELECT id FROM changes WHERE watch_id = ? AND state = 'confirmed' ORDER BY id DESC LIMIT 1 OFFSET ?`,
        id,
        CONFIRMED_KEPT - 1,
      );
      if (keptFrom !== undefined) {
        deleted += this.run(
          `DELETE FROM changes WHERE id IN (SELECT id FROM changes WHERE watch_id = ? AND state = 'confirmed' AND id < ? ORDER BY id LIMIT ?)`,
          id,
          keptFrom.id,
          excess,
        );
      }
    }
    const snapshotCut = this.one<{ id: number }>(
      `SELECT id FROM snapshots WHERE watch_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?`,
      id,
      SNAPSHOTS_KEPT - 1,
    );
    if (snapshotCut !== undefined) {
      deleted += this.run(
        `DELETE FROM snapshots WHERE watch_id = ?1 AND id < ?2
           AND id NOT IN (SELECT coalesce(baseline_id, 0) FROM watches WHERE id = ?1)
           AND id NOT IN (SELECT coalesce(seen_snapshot_id, 0) FROM watches WHERE id = ?1)
           AND id NOT IN (SELECT value FROM watches, json_each(coalesce(reads, '[]')) WHERE watches.id = ?1)
           AND id NOT IN (SELECT coalesce(snapshot_id, 0) FROM changes WHERE watch_id = ?1 AND state = 'pending')
           AND id NOT IN (SELECT coalesce(before_snapshot_id, 0) FROM changes WHERE watch_id = ?1 AND state = 'pending')`,
        id,
        snapshotCut.id,
      );
    }
    return deleted;
  }
}
