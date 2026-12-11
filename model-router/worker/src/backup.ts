/**
 * Request-log copies: the daily one under `daily/<date>/`, and Home's backup_now (ops-catalog.ts) under
 * `manual/<start>/` with the same steps. The engine owns the cursors and Alarm; this module owns no runtime state.
 *
 * The code keeps the copies, not a bucket lifecycle: after a daily copy completes, `planDailyPrune` names what goes (every
 * daily copy but the newest DAILY_KEEP complete ones and the one being written, and a manual copy once it is older than
 * the oldest daily copy kept), and `pruneStep` deletes it a bounded batch per Alarm. The code therefore never deletes a
 * copy until a newer daily copy completes (a bucket expiry rule, while one is declared, still expires copies by age);
 * while it runs daily, a retained body stays in the backups about as long as before, up to about fourteen days (seven
 * in the body bucket, seven more in the oldest copy).
 */
export interface BackupEnv {
  DB: D1Database;
  REQUEST_BODIES: R2Bucket;
  BACKUPS: R2Bucket;
}

export const METADATA_PAGE_SIZE = 100;
export const BODIES_PER_STEP = 10;
/** Where backup_now's copies go; only the newest complete one is kept (pruneManualStep), the daily ones never move. */
export const MANUAL_ROOT = 'manual/';
/** A manual copy's prefix: `manual/YYYY-MM-DDTHHMMSSZ/`, the job's start in UTC. */
export const MANUAL_PREFIX = /^manual\/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\/$/;
/** At most this many objects of an older manual copy are deleted in one step (one R2 list and one delete). */
export const PRUNE_KEYS_PER_STEP = 1000;
/** Where the daily copies go: `daily/YYYY-MM-DD/`, the job's start date in UTC. */
export const DAILY_ROOT = 'daily/';
export const DAILY_PREFIX = /^daily\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/$/;
/** Complete daily copies kept, the newest first (a week of them). */
export const DAILY_KEEP = 7;
/** At most this many listing pages of copy prefixes are read to plan a prune (a page holds 1,000). */
const MAX_PREFIX_PAGES = 10;

export interface RequestRow {
  id: string;
  state: string;
  body_key: string;
  content_expire_ms: number;
  generation_json: string;
  [column: string]: string | number | null;
}
export interface BackupCounts {
  requests: number;
  bodies: number;
  body_bytes: number;
}
export interface BackupCursor {
  prefix: string;
  started_ms: number;
  phase: 'start' | 'metadata' | 'bodies';
  max_rowid: number;
  after_rowid: number;
  page: number;
  body_offset: number;
  counts: BackupCounts;
  /** When the Alarm last finished a step of this daily job (epoch ms); absent before its first. backup_now reads it. */
  stepped_ms?: number;
}
export interface BackupComplete extends BackupCounts {
  started_ms: number;
  completed_ms: number;
  page_count: number;
}
export interface BackupStep {
  next: BackupCursor | null;
  finished: boolean;
  counts: BackupCounts;
}

/** The prefix of a manual copy started at `now`. */
export function manualPrefix(now: number): string {
  const time = new Date(now).toISOString();
  return `${MANUAL_ROOT}${time.slice(0, 10)}T${time.slice(11, 19).replaceAll(':', '')}Z/`;
}

/** A new job started at `now`: the day's daily copy, or a manual one (backup_now). */
export function newBackup(now: number, trigger: 'daily' | 'manual' = 'daily'): BackupCursor {
  return {
    prefix: trigger === 'manual' ? manualPrefix(now) : `daily/${new Date(now).toISOString().slice(0, 10)}/`,
    started_ms: now,
    phase: 'start',
    max_rowid: 0,
    after_rowid: 0,
    page: 0,
    body_offset: 0,
    counts: { requests: 0, bodies: 0, body_bytes: 0 },
  };
}

export function pageKey(prefix: string, page: number): string {
  return `${prefix}requests/${String(page).padStart(5, '0')}.ndjson.gz`;
}

export function bodyKey(prefix: string, originalKey: string): string {
  if (!/^requests\/[a-z][a-z0-9-]*\/[a-zA-Z0-9_-]+\.json$/.test(originalKey))
    throw new Error('backup_invalid_body_key');
  return `${prefix}bodies/${originalKey}`;
}

/** Expired or already unavailable content is not part of a retained-body copy. */
export function hasRetainedBody(row: RequestRow, at: number): boolean {
  const record = JSON.parse(row.generation_json) as {
    generation?: object;
    content_available?: boolean;
    content_unavailable?: boolean;
  };
  const available = record.generation ? record.content_available === true : record.content_unavailable !== true;
  return row.content_expire_ms > at && available;
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const compressed = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(compressed).arrayBuffer();
}

async function readPage(env: BackupEnv, cursor: BackupCursor): Promise<RequestRow[]> {
  const object = await env.BACKUPS.get(pageKey(cursor.prefix, cursor.page));
  if (!object) throw new Error('backup_metadata_page_missing');
  const text = await new Response(object.body.pipeThrough(new DecompressionStream('gzip'))).text();
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RequestRow);
}

/** A failed step leaves its input cursor unchanged; retrying it writes the same bounded keys. */
export async function backupStep(env: BackupEnv, cursor: BackupCursor, now = Date.now()): Promise<BackupStep> {
  const next = { ...cursor, counts: { ...cursor.counts } };
  if (next.phase === 'start') {
    const complete = await env.BACKUPS.get(`${next.prefix}complete.json`);
    if (complete) {
      const saved = await complete.json<BackupComplete>();
      return {
        next: null,
        finished: true,
        counts: { requests: saved.requests, bodies: saved.bodies, body_bytes: saved.body_bytes },
      };
    }
    const last = await env.DB.prepare('SELECT max(rowid) AS n FROM requests').first<{ n: number | null }>();
    next.max_rowid = last?.n ?? 0;
    next.phase = 'metadata';
    return { next, finished: false, counts: next.counts };
  }
  if (next.phase === 'metadata') {
    const page = await env.DB.prepare(
      "SELECT rowid AS _backup_rowid, * FROM requests WHERE rowid > ? AND rowid <= ? AND state != 'running' ORDER BY rowid LIMIT ?",
    )
      .bind(next.after_rowid, next.max_rowid, METADATA_PAGE_SIZE)
      .all<RequestRow & { _backup_rowid: number }>();
    if (page.results.length === 0) {
      const complete: BackupComplete = {
        ...next.counts,
        started_ms: next.started_ms,
        completed_ms: now,
        page_count: next.page,
      };
      await env.BACKUPS.put(`${next.prefix}complete.json`, JSON.stringify(complete), {
        httpMetadata: { contentType: 'application/json' },
      });
      return { next: null, finished: true, counts: next.counts };
    }
    const rows: RequestRow[] = [];
    for (const { _backup_rowid, ...row } of page.results) {
      next.after_rowid = _backup_rowid;
      rows.push(row);
    }
    const pageText = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    await env.BACKUPS.put(pageKey(next.prefix, next.page), await gzip(pageText), {
      httpMetadata: { contentType: 'application/gzip' },
    });
    next.counts.requests += rows.length;
    next.phase = 'bodies';
    next.body_offset = 0;
    return { next, finished: false, counts: next.counts };
  }
  const rows = await readPage(env, next);
  let copied = 0;
  while (next.body_offset < rows.length && copied < BODIES_PER_STEP) {
    const row = rows[next.body_offset];
    if (row === undefined) break;
    if (hasRetainedBody(row, next.started_ms)) {
      const key = bodyKey(next.prefix, row.body_key);
      const object = await env.REQUEST_BODIES.get(row.body_key);
      if (!object) throw new Error('backup_retained_body_missing');
      await env.BACKUPS.put(key, object.body, {
        httpMetadata: object.httpMetadata ?? {},
        customMetadata: object.customMetadata ?? {},
      });
      next.counts.bodies += 1;
      next.counts.body_bytes += object.size;
      copied += 1;
    }
    next.body_offset += 1;
  }
  if (next.body_offset === rows.length) {
    next.page += 1;
    next.phase = 'metadata';
    next.body_offset = 0;
  }
  return { next, finished: false, counts: next.counts };
}

/**
 * One bounded step of keeping only the newest manual copy: deletes up to PRUNE_KEYS_PER_STEP objects of one manual copy
 * that `keep` does not name (an older complete copy, or a failed job's parts) and answers whether one may remain. Never
 * touches `daily/`; the daily prune (planDailyPrune) deletes the kept manual copy once it is older than every daily copy
 * kept.
 */
export async function pruneManualStep(bucket: R2Bucket, keep: readonly string[]): Promise<boolean> {
  const copies = await bucket.list({ prefix: MANUAL_ROOT, delimiter: '/' });
  const stale = copies.delimitedPrefixes.find((prefix) => !keep.includes(prefix));
  if (stale === undefined) return false;
  const objects = await bucket.list({ prefix: stale, limit: PRUNE_KEYS_PER_STEP });
  if (objects.objects.length) await bucket.delete(objects.objects.map((object) => object.key));
  return true;
}

/** Every copy prefix directly under `root` (`daily/` or `manual/`), in key order. */
async function copyPrefixes(bucket: R2Bucket, root: string): Promise<string[]> {
  const prefixes: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PREFIX_PAGES; page += 1) {
    const listed = await bucket.list({ prefix: root, delimiter: '/', ...(cursor ? { cursor } : {}) });
    prefixes.push(...listed.delimitedPrefixes);
    if (!listed.truncated) return prefixes;
    cursor = listed.cursor;
  }
  throw new Error('backup_too_many_copies');
}

/**
 * The copies to delete once a daily copy completed: every daily copy but the newest DAILY_KEEP complete ones (a copy is
 * complete once its `complete.json` exists) and `current`, the one a daily job is writing (none when null); and, once
 * DAILY_KEEP daily copies are complete, every manual copy started on a day before the oldest of them. A failed daily
 * job's parts go with the older copies, as they never restore. Reads two listings and at most one head per daily copy.
 */
export async function planDailyPrune(bucket: R2Bucket, current: string | null): Promise<string[]> {
  const daily = (await copyPrefixes(bucket, DAILY_ROOT))
    .filter((prefix) => DAILY_PREFIX.test(prefix))
    .sort()
    .reverse();
  const kept: string[] = [];
  for (const prefix of daily) {
    if (kept.length === DAILY_KEEP) break;
    if (prefix !== current && (await bucket.head(`${prefix}complete.json`)) !== null) kept.push(prefix);
  }
  const doomed = daily.filter((prefix) => prefix !== current && !kept.includes(prefix)).sort();
  const last = kept.at(-1);
  const oldest = kept.length === DAILY_KEEP && last !== undefined ? last.slice(DAILY_ROOT.length, -1) : null;
  if (oldest === null) return doomed;
  const manual = (await copyPrefixes(bucket, MANUAL_ROOT)).filter(
    (prefix) => MANUAL_PREFIX.test(prefix) && prefix.slice(MANUAL_ROOT.length, MANUAL_ROOT.length + 10) < oldest,
  );
  return [...doomed, ...manual.sort()];
}

/**
 * One bounded step of a daily prune: deletes up to PRUNE_KEYS_PER_STEP objects of the first copy in `doomed` and answers
 * the copies still to delete (the first one again while objects of it may remain).
 */
export async function pruneStep(bucket: R2Bucket, doomed: readonly string[]): Promise<string[]> {
  const [first, ...rest] = doomed;
  if (first === undefined) return [];
  if (!DAILY_PREFIX.test(first) && !MANUAL_PREFIX.test(first)) return rest;
  const objects = await bucket.list({ prefix: first, limit: PRUNE_KEYS_PER_STEP });
  if (objects.objects.length) await bucket.delete(objects.objects.map((object) => object.key));
  return objects.truncated ? [first, ...rest] : rest;
}

/** A count in a completion marker or a drill: a safe integer, zero or more. */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A completion marker whose counts and times the restore can trust (tools/backup-restore.ts and the drill). */
export function validCompletion(value: unknown): value is BackupComplete {
  if (!value || typeof value !== 'object') return false;
  const marker = value as Partial<BackupComplete>;
  return [
    marker.page_count,
    marker.requests,
    marker.bodies,
    marker.body_bytes,
    marker.started_ms,
    marker.completed_ms,
  ].every(isCount);
}

/**
 * A page line the restore writes back as one row: a JSON object with a string `id`, not a running call, column names
 * the restore can quote, and values it can bind (null, a finite number or a string).
 */
export function restorableRow(value: unknown): value is RequestRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || row.state === 'running') return false;
  return Object.entries(row).every(
    ([column, field]) =>
      /^[a-z_][a-z0-9_]*$/.test(column) &&
      (field === null || typeof field === 'string' || (typeof field === 'number' && Number.isFinite(field))),
  );
}

/**
 * Restore drill (docs/backup.md "恢复演练"). Once a month the Alarm restores the newest complete daily copy into a
 * scratch table of the object's own SQLite, created from the live D1 `requests` table's own CREATE statement, and checks
 * it against the copy's `complete.json`: every page is there and gunzips, every line is a row the restore writes back
 * and the table's constraints accept, every retained body is in the copy, and the counts and body bytes are the
 * marker's. One page and its bodies' heads per step; it never writes R2 or D1, and the scratch table goes at the end.
 */
export const DRILL_TABLE = 'drill_requests';
/**
 * A passed drill is repeated this long after it ended; any other a day after. Six days, inside DAILY_KEEP: the copy a
 * drill proved is still kept when the next one runs, so while drills pass a proven copy always exists
 * (contracts/backup-retention-v1 rule 4). The cleanup does not pin that copy instead, because a pinned copy would hold
 * request bodies past the owner's fourteen days (docs/backup.md).
 */
export const DRILL_PASS_INTERVAL_MS = 6 * 86_400_000;
export const DRILL_RETRY_INTERVAL_MS = 86_400_000;
/**
 * No passed drill for this long, counted from the first one while none passed, is `restore_drill_stale`: about when the
 * copy the last passed drill proved leaves the DAILY_KEEP kept.
 */
export const DRILL_STALE_MS = 7 * 86_400_000;
/** Provider failures in a row that end a drill as `provider_error`, a minute apart. */
export const DRILL_ATTEMPTS = 3;
export const DRILL_RETRY_DELAY_MS = 60_000;

export type DrillOutcome =
  | 'ok'
  | 'no_backup'
  | 'manifest_invalid'
  | 'part_missing'
  | 'gzip_invalid'
  | 'row_invalid'
  | 'count_mismatch'
  | 'size_mismatch'
  | 'provider_error'
  | 'scratch_error';

/** Outcomes that say the drill could not run, not that the copy is wrong: they do not raise restore_drill_failed. */
const DRILL_NOT_RUN: readonly DrillOutcome[] = ['provider_error', 'scratch_error'];

/** A drill in progress: the copy it restores once planned (`prefix` null before), the next page and what it counted. */
export interface DrillRun {
  started_ms: number;
  prefix: string | null;
  complete: BackupComplete | null;
  page: number;
  requests: number;
  bodies: number;
  body_bytes: number;
  /** Provider failures in a row at this step. */
  failures: number;
}
/** The drill's facts in the object's storage. */
export interface DrillState {
  /** When the drill was first armed: staleness counts from here while no drill passed. */
  first_ms: number;
  run: DrillRun | null;
  last: { ended_ms: number; outcome: DrillOutcome; requests: number; bodies: number } | null;
  passed_ms: number | null;
}
/** What one Alarm turn of the drill leaves: the state to store and when to wake again (null: no hurry). */
export interface DrillTurn {
  state: DrillState;
  wake: number | null;
}

class DrillFinding extends Error {
  readonly outcome: DrillOutcome;
  constructor(outcome: DrillOutcome) {
    super(outcome);
    this.outcome = outcome;
  }
}

export function newDrillState(now: number): DrillState {
  return { first_ms: now, run: null, last: null, passed_ms: null };
}

export function drillDue(state: DrillState, now: number): boolean {
  if (state.run) return true;
  if (!state.last) return true;
  const interval = state.last.outcome === 'ok' ? DRILL_PASS_INTERVAL_MS : DRILL_RETRY_INTERVAL_MS;
  return now - state.last.ended_ms >= interval;
}

/** The drill's part of Ops: whether the newest drill found a fault, whether a pass is overdue, and its age. */
export function drillReport(
  state: DrillState | null,
  now: number,
): { failed: boolean; stale: boolean; passedAgeHours: number | null } {
  if (!state) return { failed: false, stale: false, passedAgeHours: null };
  const failed = state.last !== null && state.last.outcome !== 'ok' && !DRILL_NOT_RUN.includes(state.last.outcome);
  const since = state.passed_ms ?? state.first_ms;
  return {
    failed,
    stale: now - since > DRILL_STALE_MS,
    passedAgeHours: state.passed_ms === null ? null : Math.floor((now - state.passed_ms) / 3_600_000),
  };
}

/** The newest daily copy whose `complete.json` is there, or null. */
export async function newestCompleteDaily(bucket: R2Bucket): Promise<string | null> {
  const daily = (await copyPrefixes(bucket, DAILY_ROOT))
    .filter((prefix) => DAILY_PREFIX.test(prefix))
    .sort()
    .reverse();
  for (const prefix of daily) if ((await bucket.head(`${prefix}complete.json`)) !== null) return prefix;
  return null;
}

/** The scratch table's CREATE statement: the live table's own, renamed. */
export function scratchTableSql(liveSql: string): string {
  const renamed = liveSql.replace(
    /^CREATE TABLE\s+(?:"requests"|`requests`|\[requests\]|requests)\s*\(/i,
    `CREATE TABLE ${DRILL_TABLE} (`,
  );
  if (renamed === liveSql) throw new DrillFinding('scratch_error');
  return renamed;
}

function dropScratch(sql: SqlStorage): void {
  try {
    sql.exec(`DROP TABLE IF EXISTS ${DRILL_TABLE}`);
  } catch {
    // The next drill drops it again before it creates it.
  }
}

async function planDrill(env: BackupEnv, sql: SqlStorage, run: DrillRun): Promise<DrillRun> {
  const prefix = await newestCompleteDaily(env.BACKUPS);
  if (prefix === null) throw new DrillFinding('no_backup');
  const object = await env.BACKUPS.get(`${prefix}complete.json`);
  if (!object) return run; // Pruned between the listing and the read: plan again.
  let marker: unknown;
  try {
    marker = await object.json<unknown>();
  } catch {
    throw new DrillFinding('manifest_invalid');
  }
  if (!validCompletion(marker)) throw new DrillFinding('manifest_invalid');
  const live = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'").first<{
    sql: string | null;
  }>();
  if (!live?.sql) throw new DrillFinding('scratch_error');
  const create = scratchTableSql(live.sql);
  try {
    sql.exec(`DROP TABLE IF EXISTS ${DRILL_TABLE}`);
    sql.exec(create);
  } catch {
    throw new DrillFinding('scratch_error');
  }
  return { ...run, prefix, complete: marker, page: 0, requests: 0, bodies: 0, body_bytes: 0 };
}

/** A copy pruned while the drill read it (seven newer daily copies completed meanwhile) is planned again, not a fault. */
async function goneOr(env: BackupEnv, prefix: string, run: DrillRun, outcome: DrillOutcome): Promise<DrillRun> {
  if ((await env.BACKUPS.head(`${prefix}complete.json`)) === null) return { ...run, prefix: null, complete: null };
  throw new DrillFinding(outcome);
}

/** One page of the planned copy at `prefix`, written back into the scratch table. */
async function drillPage(
  env: BackupEnv,
  sql: SqlStorage,
  run: DrillRun,
  prefix: string,
  complete: BackupComplete,
): Promise<DrillRun> {
  const object = await env.BACKUPS.get(pageKey(prefix, run.page));
  if (!object) return goneOr(env, prefix, run, 'part_missing');
  let text: string;
  try {
    text = await new Response(object.body.pipeThrough(new DecompressionStream('gzip'))).text();
  } catch {
    throw new DrillFinding('gzip_invalid');
  }
  const rows: RequestRow[] = [];
  for (const line of text.split('\n').filter(Boolean)) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new DrillFinding('row_invalid');
    }
    if (!restorableRow(value)) throw new DrillFinding('row_invalid');
    rows.push(value);
  }
  // The bodies first: a provider failure there retries the turn before it wrote anything.
  const retained: string[] = [];
  for (const row of rows) {
    try {
      if (hasRetainedBody(row, complete.started_ms)) retained.push(bodyKey(prefix, row.body_key));
    } catch {
      throw new DrillFinding('row_invalid');
    }
  }
  let bytes = 0;
  for (const key of retained) {
    const body = await env.BACKUPS.head(key);
    if (!body) return goneOr(env, prefix, run, 'part_missing');
    bytes += body.size;
  }
  // Then the rows, each written back as the restore writes it. A turn the Alarm runs again first takes its own rows out,
  // so an id the copy holds twice leaves the final count short (count_mismatch).
  try {
    for (const row of rows) {
      sql.exec(`DELETE FROM ${DRILL_TABLE} WHERE id = ?`, row.id);
      const columns = Object.keys(row);
      sql.exec(
        `INSERT INTO ${DRILL_TABLE} (${columns.map((column) => `"${column}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        ...columns.map((column) => row[column] ?? null),
      );
    }
  } catch {
    throw new DrillFinding('row_invalid');
  }
  return {
    ...run,
    page: run.page + 1,
    requests: run.requests + rows.length,
    bodies: run.bodies + retained.length,
    body_bytes: run.body_bytes + bytes,
  };
}

function drillCheck(sql: SqlStorage, run: DrillRun, complete: BackupComplete): DrillOutcome {
  if (run.requests !== complete.requests || run.bodies !== complete.bodies) return 'count_mismatch';
  if (run.body_bytes !== complete.body_bytes) return 'size_mismatch';
  let restored: number;
  try {
    restored = sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${DRILL_TABLE}`).one().n;
  } catch {
    return 'scratch_error';
  }
  return restored === complete.requests ? 'ok' : 'count_mismatch';
}

function ended(state: DrillState, run: DrillRun, outcome: DrillOutcome, now: number, sql: SqlStorage): DrillTurn {
  dropScratch(sql);
  console.log(
    JSON.stringify({ event: 'restore_drill', outcome, pages: run.page, requests: run.requests, bodies: run.bodies }),
  );
  return {
    state: {
      ...state,
      run: null,
      last: { ended_ms: now, outcome, requests: run.requests, bodies: run.bodies },
      passed_ms: outcome === 'ok' ? now : state.passed_ms,
    },
    wake: null,
  };
}

/**
 * One Alarm turn of the drill, while no backup job, manual copy or prune has a step due: null when no drill is due,
 * else the state to store and when to wake. A step's provider failure is tried again a minute later from the same
 * step, DRILL_ATTEMPTS in a row end the drill as `provider_error`; a finding ends it at once.
 */
export async function drillTurn(
  env: BackupEnv,
  sql: SqlStorage,
  state: DrillState,
  now: number,
): Promise<DrillTurn | null> {
  if (!drillDue(state, now)) return null;
  const run: DrillRun = state.run ?? {
    started_ms: now,
    prefix: null,
    complete: null,
    page: 0,
    requests: 0,
    bodies: 0,
    body_bytes: 0,
    failures: 0,
  };
  try {
    let next: DrillRun;
    if (run.prefix === null || run.complete === null) next = await planDrill(env, sql, run);
    else if (run.page < run.complete.page_count) next = await drillPage(env, sql, run, run.prefix, run.complete);
    else return ended(state, run, drillCheck(sql, run, run.complete), now, sql);
    return { state: { ...state, run: { ...next, failures: 0 } }, wake: now + 1000 };
  } catch (error) {
    if (error instanceof DrillFinding) return ended(state, run, error.outcome, now, sql);
    const failures = run.failures + 1;
    if (failures >= DRILL_ATTEMPTS) return ended(state, run, 'provider_error', now, sql);
    return { state: { ...state, run: { ...run, failures } }, wake: now + DRILL_RETRY_DELAY_MS };
  }
}
