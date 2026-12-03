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
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as RequestRow);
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
    ).bind(next.after_rowid, next.max_rowid, METADATA_PAGE_SIZE).all<RequestRow & { _backup_rowid: number }>();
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
    const row = rows[next.body_offset]!;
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
  const daily = (await copyPrefixes(bucket, DAILY_ROOT)).filter((prefix) => DAILY_PREFIX.test(prefix)).sort().reverse();
  const kept: string[] = [];
  for (const prefix of daily) {
    if (kept.length === DAILY_KEEP) break;
    if (prefix !== current && (await bucket.head(`${prefix}complete.json`)) !== null) kept.push(prefix);
  }
  const doomed = daily.filter((prefix) => prefix !== current && !kept.includes(prefix)).sort();
  const oldest = kept.length === DAILY_KEEP ? kept[kept.length - 1]!.slice(DAILY_ROOT.length, -1) : null;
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
