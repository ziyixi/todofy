/**
 * The daily backup's job, whatever it reads: one bounded step per Alarm of a Durable Object, into the app's own private
 * bucket. A BackupSource says what the rows are and how the manifest holds them (write.ts: a Durable Object's SQLite;
 * d1.ts: a D1 database); the rest is the same for every app and is here: when a job starts, its steps, retries and
 * failures, latest.json, the retention, manual backups and what Ops hears.
 *
 *   backups/<job start>/...            the source's parts, one gzip part of JSON lines per family and step
 *   backups/<job start>/manifest.json  written after every part: a prefix without it is incomplete
 *   latest.json                        {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-10-28T052300Z`). A job starts daily at the app's minute, and at
 * once when the object has no backup state yet. A cursor moves only after its part is stored, so a failed step repeats
 * from there and overwrites the same keys. BACKUP_MAX_ERRORS failed steps in a row fail the job, which starts again
 * BACKUP_FAILED_RETRY_MS later, or at the next daily start after BACKUP_MAX_FAILED_JOBS failed jobs in a row. A job never
 * touches another backup; after its manifest, all but the newest BACKUP_KEEP (or the app's larger `keep`) complete scheduled backups (and, for an app
 * with manual backups, the newest complete manual one) are deleted with every incomplete prefix older than it, from one
 * listing.
 *
 * A manual backup is the same job started at once for an operation run: the manifest object's R2 metadata says
 * `trigger: manual`, it keeps the daily schedule and the failed-job count as they were, and its end is reported in the
 * transaction that stores it.
 *
 * The job's state lives in the object's KV under `backup`, with the field names the apps always stored, so a job that
 * runs across a release goes on. Logs carry keys, counts and codes only, never row content.
 */
import { drillRecord, provenBackup } from './drill.ts';
import { type CheckedPart, type Families, MANIFEST, sha256Hex } from './verify.ts';

export const BACKUP_ROOT = 'backups/';
export const LATEST = 'latest.json';
/** The manifest object's R2 metadata key (and the manifest's field) that says what started the job. */
export const TRIGGER = 'trigger';
/** The KV key of the job's state. */
export const BACKUP_KEY = 'backup';

// Plain literals, not `24 * HOUR_MS` or `4 << 20`: the Workers' bundler keeps a computed top-level constant even when an
// app uses none of this file, and every app that only verifies would carry it.
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Complete scheduled backups kept, the new one included. */
export const BACKUP_KEEP = 30;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const BACKUP_STEP_BYTES = 4_194_304; // 4 MiB
/** While a job runs, the next step comes this soon; after a failed step, BACKUP_ERROR_RETRY_MS. */
export const BACKUP_CONTINUE_MS = 1000;
export const BACKUP_ERROR_RETRY_MS = 60_000;
export const BACKUP_MAX_ERRORS = 3;
export const BACKUP_FAILED_RETRY_MS = HOUR_MS;
export const BACKUP_MAX_FAILED_JOBS = 3;
/** backup_stale: no complete backup for this long, or since the first step while there is none. */
export const BACKUP_STALE_MS = 259_200_000; // 72 hours
const MAX_LIST_PAGES = 10;

export type BackupPart = CheckedPart;
export type BackupStorage = Pick<DurableObjectStorage, 'sql' | 'kv' | 'transactionSync'>;

/** What every job remembers; its source adds its own cursors. */
export interface JobBase {
  /** The operation run of a manual job; absent for a scheduled one. */
  manual?: string;
  prefix: string;
  started_at: number;
  next_at: number;
  errors: number;
}
export interface JobState<J extends JobBase> {
  /** When the object ran its first job (ms): a first backup's stale time runs from it. */
  since: number | null;
  /** When the next job may start (ms); 0 at once. */
  next_run: number;
  /** Failed scheduled jobs since the last complete scheduled one: a manual job leaves it, as it leaves next_run. */
  failed_jobs: number;
  status: 'never' | 'ok' | 'failed';
  last_backup_at: number | null;
  last_key: string;
  error_code: string;
  job: J | null;
}
/** What status and Ops report: none of it without the binding. */
export interface BackupFacts {
  status: 'never' | 'ok' | 'failed' | 'running';
  last_backup_at: number | null;
  last_key: string;
  since: number | null;
  /** A job runs after one that failed. */
  retrying?: true;
}
/** What a manual backup decides by, read at the moment of the decision. */
export interface ManualFacts {
  /** The bucket is bound: the deployment's only backup switch. */
  configured: boolean;
  /** No row a backup would hold: a job would write nothing. */
  empty: boolean;
  /** A job, scheduled or manual, is running. */
  active: boolean;
  /** When the last complete backup finished (ms), or null. */
  lastComplete: number | null;
}
/** How a manual job ended, reported in the step that stores its end: counters `rows`, `parts` and `bytes`. */
export interface ManualEnd {
  runId: string;
  succeeded: boolean;
  code: string | null;
  counters: Record<string, number>;
}

/**
 * Runs a step inside the app's own bookkeeping, such as a span of its tracing. `job` names the backup and is the same
 * in all its steps, which run in different Alarms.
 */
export type AroundStep = (step: 'export' | 'finish', job: string, run: () => Promise<void>) => Promise<void>;

/** How to read an app's manifest: its `format`, and where it lists the parts. */
export interface ManifestShape {
  readonly format: string;
  readonly families: Families;
}

/** What a job backs up, and how its manifest holds it. */
export interface BackupSource<J extends JobBase> extends ManifestShape {
  /** The UTC minute of the day the daily job starts (05:23 → 323). */
  readonly runMinute: number;
  /** Complete scheduled backups kept; BACKUP_KEEP, which the retention contract's cases check, when absent, never fewer. */
  readonly keep?: number | undefined;
  /** Manual backups: a manifest's metadata says what started its job, and retention keeps the newest manual one. */
  readonly manual?: boolean | undefined;
  /** No row to back up (a new object waiting for its restore): no job starts that day. */
  readonly empty: (storage: BackupStorage) => boolean;
  /** What a new job remembers besides JobBase. */
  readonly start: () => Omit<J, keyof JobBase>;
  /** Whether the job's first step planned what it reads. */
  readonly planned: (job: J) => boolean;
  /** Whether every row planned is stored. */
  readonly exported: (job: J) => boolean;
  /** One step: plans on the first, then stores one part per family it reads, up to BACKUP_STEP_BYTES in all. */
  readonly step: (job: J, storage: BackupStorage, bucket: R2Bucket) => Promise<void>;
  readonly manifest: (job: J, now: number, storage: BackupStorage) => object | Promise<object>;
  readonly parts: (job: J) => readonly BackupPart[];
  readonly around?: AroundStep | undefined;
}

/** One app's backup job, bound to its source. */
export interface BackupJob extends ManifestShape {
  /** The next daily start after `now`; with `skipToday`, not on `now`'s UTC day (a backup finished early). */
  nextRun: (now: number, skipToday?: boolean) => number;
  /** The facts status and Ops report, and when the next step is due: Infinity without the binding. */
  backupStatus: (storage: BackupStorage, bucket: R2Bucket | undefined) => { facts: BackupFacts | null; due: number };
  manualFacts: (storage: BackupStorage, bucket: R2Bucket | undefined) => ManualFacts;
  /**
   * Starts the manual job of the run `runId` at once. Its caller found no job running and the store not empty in the
   * same synchronous transaction, and arms the Alarm.
   */
  startManual: (storage: BackupStorage, runId: string, now: number) => void;
  /** The manual job of `runId` while it is the current job: queued until its first step plans, then running. */
  manualProgress: (storage: BackupStorage, runId: string) => 'queued' | 'running' | null;
  /**
   * Runs the step due at `now`, if any. The caller arms the Alarm for backupStatus().due; `ended` records a manual job's
   * end in the transaction that stores it.
   */
  runBackup: (
    storage: BackupStorage,
    bucket: R2Bucket | undefined,
    now: number,
    ended?: (end: ManualEnd) => void,
  ) => Promise<void>;
}

/** Keys, counts and codes only: never row content. */
export function backupLog(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ backup: fields }));
}

/** `2026-10-28T05:23:00Z`: a manifest's times. */
export function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The first `minute` (UTC minute of the day) after `now`; with `skipToday`, not on `now`'s UTC day. */
export function nextDaily(now: number, minute: number, skipToday = false): number {
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  let at = day + minute * 60_000;
  if (at <= now || skipToday) at += DAY_MS;
  return at;
}

/** The key of a family's `index`th part (from 1): `<prefix><family>/<index:05d>.ndjson.gz`. */
export function partKey(prefix: string, family: string, index: number): string {
  return `${prefix}${family}/${String(index).padStart(5, '0')}.ndjson.gz`;
}

/** Stores `lines` gzipped under `key`, with the SHA-256 in the object's metadata, and answers the manifest's entry. */
export async function storePart(bucket: R2Bucket, key: string, lines: readonly string[]): Promise<BackupPart> {
  const gzip = new Blob([`${lines.join('\n')}\n`]).stream().pipeThrough(new CompressionStream('gzip'));
  const data = new Uint8Array(await new Response(gzip).arrayBuffer());
  const sha256 = await sha256Hex(data);
  await bucket.put(key, data, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256 } });
  return { key, rows: lines.length, bytes: data.byteLength, sha256 };
}

/** The rows or bytes of `parts` together. */
export const total = (parts: readonly BackupPart[], field: 'rows' | 'bytes'): number =>
  parts.reduce((sum, part) => sum + part[field], 0);

/**
 * After the backup `current`: every complete scheduled backup but the newest `keep` (`current` counts when it is one),
 * every incomplete one older than `current`, and, with `manual` set (an app with manual backups; true when `current` is
 * one), every complete manual backup but the newest. A manifest without the manual metadata is a scheduled backup's.
 * `pinned`, the backup the newest passed restore drill proved (drill.ts provenBackup), is never deleted: until the next
 * drill passes it is the only copy known to restore. contracts/backup-retention-v1 holds this to its cases.
 * One listing of the backups (with the manifests' metadata when `manual` is set) finds them all, so the cleanup costs a
 * few R2 calls however many backups there are.
 */
export async function applyRetention(
  bucket: R2Bucket,
  current: string,
  keep: number,
  manual?: boolean,
  pinned?: string,
): Promise<void> {
  const keys = new Map<string, string[]>();
  const complete = new Set<string>();
  const manuals = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the backups');
    const listed = await bucket.list({
      prefix: BACKUP_ROOT,
      limit: 1000,
      ...(manual === undefined ? {} : { include: ['customMetadata'] }),
      ...(cursor ? { cursor } : {}),
    });
    for (const { key, customMetadata } of listed.objects) {
      const prefix = key.slice(0, key.indexOf('/', BACKUP_ROOT.length) + 1);
      if (!prefix || prefix >= current) continue;
      keys.set(prefix, [...(keys.get(prefix) ?? []), key]);
      if (key !== prefix + MANIFEST) continue;
      complete.add(prefix);
      if (manual !== undefined && customMetadata?.[TRIGGER] === 'manual') manuals.add(prefix);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  const newest = (prefixes: string[], count: number) => prefixes.sort().reverse().slice(0, count);
  const kept = new Set([
    ...newest(
      [...complete].filter((prefix) => !manuals.has(prefix)),
      manual ? keep : keep - 1,
    ),
    ...newest([...manuals], manual ? 0 : 1),
    ...(pinned === undefined ? [] : [pinned]),
  ]);
  const doomed = [...keys].filter(([prefix]) => !kept.has(prefix));
  const deleted = doomed.flatMap(([, objects]) => objects);
  for (let index = 0; index < deleted.length; index += 1000) await bucket.delete(deleted.slice(index, index + 1000));
  for (const [prefix] of doomed) backupLog({ deleted: prefix });
}

/** One of a backup's conditions, with the severity as the app writes it (its proto's, or a word). */
export interface BackupSignal<Code extends string, S> {
  readonly code: Code;
  readonly severity: S;
  readonly metrics: Record<string, number>;
}

/**
 * Ops' view of a backup: the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale (critical) and backup_failed (warning: the last job that ended failed, also while a later one runs, so
 * only a success clears it). Nothing without the binding.
 */
export function backupOps<S>(
  facts: Pick<BackupFacts, 'status' | 'last_backup_at' | 'since' | 'retrying'> | null,
  now: number,
  severity: { critical: S; warning: S },
) {
  const counters: Record<string, number> = {};
  const signals: BackupSignal<'backup_stale' | 'backup_failed', S>[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  if (age !== null) counters.backup_age_seconds = age;
  const since = last ?? facts?.since ?? null;
  if (since !== null && now - since > BACKUP_STALE_MS)
    signals.push({
      code: 'backup_stale',
      severity: severity.critical,
      metrics: age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 },
    });
  if (facts?.status === 'failed' || facts?.retrying)
    signals.push({ code: 'backup_failed', severity: severity.warning, metrics: {} });
  return { counters, signals, lastBackupAt: last === null ? null : new Date(last).toISOString() };
}

const newState = <J extends JobBase>(): JobState<J> => ({
  since: null,
  next_run: 0,
  failed_jobs: 0,
  status: 'never',
  last_backup_at: null,
  last_key: '',
  error_code: '',
  job: null,
});

function backupStatus(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
): { facts: BackupFacts | null; due: number } {
  if (!bucket) return { facts: null, due: Infinity };
  const state = storage.kv.get<JobState<JobBase>>(BACKUP_KEY);
  if (!state) return { facts: { status: 'never', last_backup_at: null, last_key: '', since: null }, due: 0 };
  return {
    facts: {
      status: state.job ? 'running' : state.status,
      last_backup_at: state.last_backup_at,
      last_key: state.last_key,
      since: state.since,
      ...(state.job && state.status === 'failed' ? { retrying: true as const } : {}),
    },
    due: state.job ? state.job.next_at : state.next_run,
  };
}

/** The step that finishes a job: its store, state, job and time, and the backup a drill proved (kept by retention). */
interface FinishRun<J extends JobBase> {
  readonly storage: BackupStorage;
  readonly state: JobState<J>;
  readonly job: J;
  readonly now: number;
  readonly pinned: string | undefined;
}

const triggerOf = (job: JobBase) => (job.manual === undefined ? 'scheduled' : 'manual');

/** Writes the manifest (it marks the backup complete) and latest.json, then applies retention; answers a manual job's end. */
async function finish<J extends JobBase>(
  source: BackupSource<J>,
  bucket: R2Bucket,
  run: FinishRun<J>,
): Promise<ManualEnd | null> {
  const { storage, state, job, now, pinned } = run;
  const trigger = triggerOf(job);
  const parts = source.parts(job);
  const json = { httpMetadata: { contentType: 'application/json' } };
  await bucket.put(
    job.prefix + MANIFEST,
    JSON.stringify(await source.manifest(job, now, storage), null, 1),
    source.manual ? { ...json, customMetadata: { [TRIGGER]: trigger } } : json,
  );
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  state.job = null;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  if (job.manual === undefined) {
    state.failed_jobs = 0;
    state.next_run = nextDaily(now, source.runMinute, true);
  }
  const rows = total(parts, 'rows');
  backupLog({ done: job.prefix, rows, ...(source.manual ? { trigger } : {}) });
  try {
    const keep = Math.max(source.keep ?? BACKUP_KEEP, BACKUP_KEEP);
    await applyRetention(bucket, job.prefix, keep, source.manual ? job.manual !== undefined : undefined, pinned);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    backupLog({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
  if (job.manual === undefined) return null;
  const counters = { rows, parts: parts.length, bytes: total(parts, 'bytes') };
  return { runId: job.manual, succeeded: true, code: null, counters };
}

/** Counts a failed step; at the limit the job fails (a manual one answers its end, a scheduled one is retried). */
function stepFailed<J extends JobBase>(
  source: BackupSource<J>,
  state: JobState<J>,
  job: J,
  now: number,
): ManualEnd | null {
  job.errors += 1;
  job.next_at = now + BACKUP_ERROR_RETRY_MS;
  if (job.errors < BACKUP_MAX_ERRORS) return null;
  backupLog({ failed: 'storage_error', prefix: job.prefix, ...(source.manual ? { trigger: triggerOf(job) } : {}) });
  state.job = null;
  state.status = 'failed';
  state.error_code = 'storage_error';
  if (job.manual !== undefined) return { runId: job.manual, succeeded: false, code: 'storage_error', counters: {} };
  state.failed_jobs += 1;
  state.next_run =
    state.failed_jobs < BACKUP_MAX_FAILED_JOBS ? now + BACKUP_FAILED_RETRY_MS : nextDaily(now, source.runMinute);
  return null;
}

/** The daily backup job over `source`. */
export function backupJob<J extends JobBase>(source: BackupSource<J>): BackupJob {
  const read = (storage: BackupStorage) => storage.kv.get<JobState<J>>(BACKUP_KEY);
  const around: AroundStep = source.around ?? ((_step, _job, run) => run());

  const newJob = (now: number, manual?: string): J =>
    ({
      ...(manual === undefined ? {} : { manual }),
      prefix: `${BACKUP_ROOT}${timestamp(now).replaceAll(':', '')}/`,
      started_at: now,
      next_at: now,
      errors: 0,
      ...source.start(),
    }) as J;

  /** The job due now: the running one, or a new one when the daily run is due and there are rows; null otherwise. */
  function dueJob(storage: BackupStorage, state: JobState<J>, now: number): J | null {
    if (!state.job) {
      if (state.next_run > now) return null;
      if (source.empty(storage)) {
        state.next_run = nextDaily(now, source.runMinute);
        storage.kv.put(BACKUP_KEY, state);
        return null;
      }
      state.since ??= now;
      state.job = newJob(now);
      // Stored before the step's first await: a manual start meanwhile finds this job running, and never overwrites it.
      storage.kv.put(BACKUP_KEY, state);
    }
    return state.job.next_at > now ? null : state.job;
  }

  return {
    format: source.format,
    families: source.families,
    nextRun: (now, skipToday = false) => nextDaily(now, source.runMinute, skipToday),
    backupStatus,
    manualFacts(storage, bucket) {
      const state = read(storage);
      return {
        configured: bucket !== undefined,
        empty: source.empty(storage),
        active: !!state?.job,
        lastComplete: state?.last_backup_at ?? null,
      };
    },
    startManual(storage, runId, now) {
      const state = read(storage) ?? newState<J>();
      if (state.job) throw new Error('backup_busy');
      state.since ??= now;
      state.job = newJob(now, runId);
      storage.kv.put(BACKUP_KEY, state);
    },
    manualProgress(storage, runId) {
      const job = read(storage)?.job;
      if (job?.manual !== runId) return null;
      return source.planned(job) ? 'running' : 'queued';
    },
    async runBackup(storage, bucket, now, ended) {
      if (!bucket) return;
      const state = read(storage) ?? newState<J>();
      const job = dueJob(storage, state, now);
      if (!job) return;
      const step = source.planned(job) && source.exported(job) ? 'finish' : 'export';
      let end: ManualEnd | null = null;
      try {
        await around(step, job.prefix.slice(BACKUP_ROOT.length, -1), async () => {
          if (step === 'export') return source.step(job, storage, bucket);
          const pinned = provenBackup(drillRecord(storage.kv));
          end = await finish(source, bucket, { storage, state, job, now, pinned });
        });
        job.errors = 0;
        job.next_at = now + BACKUP_CONTINUE_MS;
      } catch (error) {
        // The source or R2 failed (or a bug): the step runs again from the parts stored so far.
        backupLog({ error: error instanceof Error ? error.name : 'unknown', step, errors: job.errors + 1 });
        end = stepFailed(source, state, job, now);
      }
      storage.transactionSync(() => {
        storage.kv.put(BACKUP_KEY, state);
        if (end) ended?.(end);
      });
    },
  };
}
