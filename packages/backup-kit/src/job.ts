/**
 * The daily backup's job, whatever it reads: one bounded step per Alarm of a Durable Object, into the app's own private
 * bucket. A BackupSource says what the rows are and how the manifest holds them (write.ts: a Durable Object's SQLite;
 * d1.ts: a D1 database); the rest is the same for every app and is here: its steps, latest.json, the retention, manual
 * backups and what Ops hears. When it runs, is tried again and is given up is the app's `[[jobs]]` row (BackupClock).
 *
 *   backups/<job start>/...            the source's parts, one gzip part of JSON lines per family and step
 *   backups/<job start>/manifest.json  written after every part: a prefix without it is incomplete
 *   latest.json                        {"key": "backups/<job start>/"}, after the manifest
 *
 * `<job start>` is the UTC second the job started (`2026-10-28T052300Z`). A cursor moves only after its part is stored,
 * so a failed step repeats from there and overwrites the same keys. BACKUP_MAX_ERRORS failed steps in a row fail the
 * try; the next one, an hour later, starts over. A job never touches another backup; after its manifest, all but the
 * newest BACKUP_KEEP (or the app's larger `keep`) complete scheduled backups (and, for an app with manual backups, the
 * newest complete manual one) are deleted with every incomplete prefix older than it, from one listing.
 *
 * A manual backup is the same job started at once for an operation run: the manifest object's R2 metadata says
 * `trigger: manual`, it leaves the schedule and the failed-job count as they were, and its end is reported in the
 * transaction that stores it.
 *
 * The job's state lives in the object's KV under `backup`, with the field names the apps always stored, so a job that
 * runs across a release goes on. Logs carry keys, counts and codes only, never row content.
 */
import { causeMetrics } from '@ziyixi/ops-kit';
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import type { Job as JobReport } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import { drillRecord, provenBackup } from './drill.ts';
import { type CheckedPart, type Families, MANIFEST, sha256Hex } from './verify.ts';

export const BACKUP_ROOT = 'backups/';
export const LATEST = 'latest.json';
/** The manifest object's R2 metadata key (and the manifest's field) that says what started the job. */
export const TRIGGER = 'trigger';
/** The KV key of the job's state. */
export const BACKUP_KEY = 'backup';

// Plain literals, not `24 * 3_600_000` or `4 << 20`: the Workers' bundler keeps a computed top-level constant even when an
// app uses none of this file, and every app that only verifies would carry it.
/** Complete scheduled backups kept, the new one included. */
export const BACKUP_KEEP = 30;
/** Row JSON a step reads before it stores its parts (at least one row per table it reaches). */
export const BACKUP_STEP_BYTES = 4_194_304; // 4 MiB
/** While a job runs, the next step comes this soon; after a failed step, BACKUP_ERROR_RETRY_MS. */
export const BACKUP_CONTINUE_MS = 1000;
export const BACKUP_ERROR_RETRY_MS = 60_000;
export const BACKUP_MAX_ERRORS = 3;
/** backup_stale: no complete backup for this long, or since the first step while there is none. */
export const BACKUP_STALE_MS = 259_200_000; // 72 hours
const MAX_LIST_PAGES = 10;

export type BackupPart = CheckedPart;
export type BackupStorage = Pick<DurableObjectStorage, 'sql' | 'kv' | 'transactionSync'>;

/** What every job remembers; its source adds its own cursors. */
export interface JobBase {
  /** The operation run of a manual job; absent for a scheduled one. */
  manual?: string;
  /** The scheduled time a job backs up for and which try of it this is; absent for a manual one. */
  slot?: number;
  attempt?: number;
  prefix: string;
  started_at: number;
  next_at: number;
  errors: number;
}
export interface JobState<J extends JobBase> {
  /** When the object ran its first job (ms): a first backup's stale time runs from it. */
  since: number | null;
  /** Failed scheduled jobs since the last complete scheduled one: a manual job leaves it. */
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
  /** Why the last job that ended failed. */
  error_code?: string;
}
/** What a manual backup decides by, read at the moment of the decision. */
export interface ManualFacts {
  /** The bucket is bound: the deployment's only backup switch. */
  configured: boolean;
  /** No row a backup would hold: a job would write nothing. Read when asked for: it looks into every table. */
  readonly empty: boolean;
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

/** How to read an app's manifest: its `format`, and where it lists the parts. */
export interface ManifestShape {
  readonly format: string;
  readonly families: Families;
  /** It may name files besides the parts, under `evidence` (files.ts), which the second copy shares between backups. */
  readonly evidence?: boolean;
}

/** One try of one scheduled time, as the clock hands it to the work. */
interface BackupSlot {
  readonly at: number;
  readonly state: string;
  readonly code: string;
  readonly tries: number;
}
type BackupProgress =
  { readonly done: Readonly<Record<string, number>> } | { readonly next: number } | { readonly failed: string };
/**
 * When the scheduled job runs, is tried again and is given up: the app's `[[jobs]]` row over the object's KV,
 * `(kv) => new ScheduledJob(JOBS['links-backup'], kv)` of @ziyixi/worker-jobs.
 */
export type BackupClock = (kv: BackupStorage['kv']) => {
  due: () => number;
  slot: (at: number) => BackupSlot | undefined;
  owe: (now: number) => unknown;
  look: (now: number, work: (slot: BackupSlot) => Promise<BackupProgress>) => Promise<unknown>;
  report: (now: number) => JobReport;
};

/**
 * Runs a step inside the app's own bookkeeping, such as a span of its tracing. `job` names the backup and is the same
 * in all its steps, which run in different Alarms.
 */
export type AroundStep = (step: 'export' | 'finish', job: string, run: () => Promise<void>) => Promise<void>;

/** What a job backs up, and how its manifest holds it. */
export interface BackupSource<J extends JobBase> extends ManifestShape {
  readonly clock: BackupClock;
  /** Complete scheduled backups kept; BACKUP_KEEP, which the retention contract's cases check, when absent, never fewer. */
  readonly keep?: number | undefined;
  /**
   * What is backed up may live only so long (Model Router's request texts): exactly `keep` scheduled backups are kept,
   * the one a drill proved goes with its turn, and so does a manual one older than all of them. The app then drills more
   * often than the kept backups turn over, so a proven one is among them while drills pass (drill.ts DrillPace).
   */
  readonly expires?: boolean | undefined;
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
  /** Runs after the retention: what the deleted backups alone named goes too. */
  readonly retained?: (storage: BackupStorage, bucket: R2Bucket) => Promise<void>;
  readonly around?: AroundStep | undefined;
}

/** One app's backup job, bound to its source. */
export interface BackupJob extends ManifestShape {
  /** The facts status and Ops report, and when the next step is due: Infinity without the binding. */
  backupStatus: (storage: BackupStorage, bucket: R2Bucket | undefined) => { facts: BackupFacts | null; due: number };
  manualFacts: (storage: BackupStorage, bucket: R2Bucket | undefined) => ManualFacts;
  /** The record of the scheduled job, for the app's status. */
  jobReport: (storage: BackupStorage, now: number) => JobReport;
  /**
   * Starts the manual job of the run `runId` at once. Its caller found no job running and the store not empty in the
   * same synchronous transaction, and arms the Alarm.
   */
  startManual: (storage: BackupStorage, runId: string, now: number) => void;
  /** Forgets the job after a restore, and owes a first backup of what was restored. */
  startOver: (storage: BackupStorage, now: number) => void;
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

/** What applyRetention keeps. */
export interface Retention {
  readonly keep: number;
  /** For an app with manual backups: whether `current` is one. */
  readonly manual?: boolean | undefined;
  readonly pinned?: string | undefined;
  readonly expires?: boolean;
}

/**
 * After the backup `current`: every complete scheduled backup but the newest `keep` (`current` counts when it is one),
 * every incomplete one older than `current`, and, with `manual` set (an app with manual backups; true when `current` is
 * one), every complete manual backup but the newest. A manifest without the manual metadata is a scheduled backup's.
 * `pinned`, the backup the newest passed restore drill proved (drill.ts provenBackup), is never deleted: until the next
 * drill passes it is the only copy known to restore. With `expires`, a manual backup older than `keep` scheduled ones
 * goes too, and nothing is pinned. contracts/backup-retention-v1 holds this to its cases.
 * One listing of the backups (with the manifests' metadata when `manual` is set) finds them all, so the cleanup costs a
 * few R2 calls however many backups there are.
 */
export async function applyRetention(
  bucket: R2Bucket,
  current: string,
  { keep, manual, pinned, expires = false }: Retention,
): Promise<void> {
  const { keys, complete, manuals } = await backupsBefore(bucket, current, manual !== undefined);
  const newest = (prefixes: string[], count: number) => prefixes.sort().reverse().slice(0, count);
  const left = manual ? keep : keep - 1;
  const scheduled = newest(
    [...complete].filter((prefix) => !manuals.has(prefix)),
    left,
  );
  const oldest = expires && scheduled.length === left ? (scheduled.at(-1) ?? '') : '';
  const kept = new Set([
    ...scheduled,
    ...newest([...manuals], manual ? 0 : 1).filter((prefix) => prefix > oldest),
    ...(pinned === undefined || expires ? [] : [pinned]),
  ]);
  const doomed = [...keys].filter(([prefix]) => !kept.has(prefix));
  const deleted = doomed.flatMap(([, objects]) => objects);
  for (let index = 0; index < deleted.length; index += 1000) await bucket.delete(deleted.slice(index, index + 1000));
  for (const [prefix] of doomed) backupLog({ deleted: prefix });
}

/** The objects of every backup before `current`, which of them are complete and, with `triggers`, which are manual. */
async function backupsBefore(bucket: R2Bucket, current: string, triggers: boolean) {
  const keys = new Map<string, string[]>();
  const complete = new Set<string>();
  const manuals = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the backups');
    const listed = await bucket.list({
      prefix: BACKUP_ROOT,
      limit: 1000,
      ...(triggers ? { include: ['customMetadata'] } : {}),
      ...(cursor ? { cursor } : {}),
    });
    for (const { key, customMetadata } of listed.objects) {
      const prefix = key.slice(0, key.indexOf('/', BACKUP_ROOT.length) + 1);
      if (!prefix || prefix >= current) continue;
      keys.set(prefix, [...(keys.get(prefix) ?? []), key]);
      if (key !== prefix + MANIFEST) continue;
      complete.add(prefix);
      if (triggers && customMetadata?.[TRIGGER] === 'manual') manuals.add(prefix);
    }
    if (!listed.truncated) return { keys, complete, manuals };
    cursor = listed.cursor;
  }
}

/** One of a backup's conditions; what it costs the owner is on its card (plugin.toml `[[signals]]`). */
export interface BackupSignal<Code extends string> {
  readonly code: Code;
  readonly metrics: Record<string, number>;
}

/**
 * Ops' view of a backup: the counter backup_age_seconds and the last backup's time once there is one, the signals
 * backup_stale and backup_failed (the last job that ended failed, also while a later one runs, so only a success clears
 * it), each with the error code of that job. Nothing without the binding.
 */
export function backupOps(
  facts: Pick<BackupFacts, 'status' | 'last_backup_at' | 'since' | 'retrying' | 'error_code'> | null,
  now: number,
) {
  const counters: Record<string, number> = {};
  const signals: BackupSignal<'backup_stale' | 'backup_failed'>[] = [];
  const last = facts?.last_backup_at ?? null;
  const age = last === null ? null : Math.max(Math.floor((now - last) / 1000), 0);
  if (age !== null) counters.backup_age_seconds = age;
  const since = last ?? facts?.since ?? null;
  const why = causeMetrics([[facts?.error_code, 1]]);
  if (since !== null && now - since > BACKUP_STALE_MS)
    signals.push({
      code: 'backup_stale',
      metrics: { ...(age === null ? { has_backup: 0 } : { age_seconds: age, has_backup: 1 }), ...why },
    });
  if (facts?.status === 'failed' || facts?.retrying) signals.push({ code: 'backup_failed', metrics: why });
  return { counters, signals, lastBackupAt: last === null ? null : new Date(last).toISOString() };
}

const newState = <J extends JobBase>(): JobState<J> => ({
  since: null,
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
  clock: BackupClock,
): { facts: BackupFacts | null; due: number } {
  if (!bucket) return { facts: null, due: Infinity };
  const state = storage.kv.get<JobState<JobBase>>(BACKUP_KEY);
  const due = state?.job?.manual === undefined ? clock(storage.kv).due() : state.job.next_at;
  if (!state) return { facts: { status: 'never', last_backup_at: null, last_key: '', since: null }, due };
  return {
    facts: {
      status: state.job ? 'running' : state.status,
      last_backup_at: state.last_backup_at,
      last_key: state.last_key,
      since: state.since,
      ...(state.job && state.status === 'failed' ? { retrying: true as const } : {}),
      ...(state.status === 'failed' ? { error_code: state.error_code } : {}),
    },
    due,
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

/** How many files the manifest names besides its parts, and how many of them the app had lost; nothing without any. */
function fileCounts(manifest: object): Record<string, number> {
  const { evidence } = manifest as { evidence?: Record<'objects' | 'missing', readonly unknown[]> };
  return evidence ? { evidence_objects: evidence.objects.length, evidence_missing: evidence.missing.length } : {};
}

/** Verify the parts from the checkpoint against the bucket before making this backup discoverable. */
async function checkStoredParts(bucket: R2Bucket, prefix: string, parts: readonly BackupPart[]) {
  const pending = new Map(parts.map((part) => [part.key, part]));
  let cursor: string | undefined;
  for (let page = 0; pending.size > 0; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the backup');
    const listed = await bucket.list({
      prefix,
      limit: 1000,
      include: ['customMetadata'],
      ...(cursor ? { cursor } : {}),
    });
    for (const object of listed.objects) {
      const part = pending.get(object.key);
      if (!part) continue;
      if (object.size !== part.bytes || object.customMetadata?.['sha256'] !== part.sha256) return 'part_mismatch';
      pending.delete(object.key);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return pending.size ? 'part_missing' : null;
}

/** Writes the manifest (it marks the backup complete) and latest.json, then applies retention; answers its counts. */
async function finish<J extends JobBase>(
  source: BackupSource<J>,
  bucket: R2Bucket,
  run: FinishRun<J>,
): Promise<Record<string, number> | null> {
  const { storage, state, job, now, pinned } = run;
  const trigger = triggerOf(job);
  const parts = source.parts(job);
  const broken = await checkStoredParts(bucket, job.prefix, parts);
  if (broken) {
    // A checkpoint for a changed part cannot be resumed. The next try must export from scratch.
    fail(source, state, job, broken);
    return null;
  }
  const json = { httpMetadata: { contentType: 'application/json' } };
  const manifest = await source.manifest(job, now, storage);
  await bucket.put(
    job.prefix + MANIFEST,
    JSON.stringify(manifest, null, 1),
    source.manual ? { ...json, customMetadata: { [TRIGGER]: trigger } } : json,
  );
  await bucket.put(LATEST, JSON.stringify({ key: job.prefix }), json);
  state.job = null;
  state.status = 'ok';
  state.error_code = '';
  state.last_backup_at = now;
  state.last_key = job.prefix;
  if (job.manual === undefined) state.failed_jobs = 0;
  try {
    const { expires = false, keep = BACKUP_KEEP } = source;
    await applyRetention(bucket, job.prefix, {
      keep: expires ? keep : Math.max(keep, BACKUP_KEEP),
      manual: source.manual ? job.manual !== undefined : undefined,
      pinned,
      expires,
    });
    await source.retained?.(storage, bucket);
  } catch (error) {
    // The backup is complete; the next one retries the cleanup.
    backupLog({ retention_error: error instanceof Error ? error.name : 'unknown' });
  }
  // Last, with no wait before the caller stores the state: who reads this line finds the backup in the status.
  const rows = total(parts, 'rows');
  const files = fileCounts(manifest);
  backupLog({ done: job.prefix, rows, ...files, ...(source.manual ? { trigger } : {}) });
  return { rows, parts: parts.length, bytes: total(parts, 'bytes'), ...files };
}

/** The job ended without a backup. */
function fail<J extends JobBase>(source: BackupSource<J>, state: JobState<J>, job: J, code: string): void {
  backupLog({ failed: code, prefix: job.prefix, ...(source.manual ? { trigger: triggerOf(job) } : {}) });
  state.job = null;
  state.status = 'failed';
  state.error_code = code;
  if (job.manual === undefined) state.failed_jobs += 1;
}

/** The daily backup job over `source`. */
export function backupJob<J extends JobBase>(source: BackupSource<J>): BackupJob {
  const read = (storage: BackupStorage) => storage.kv.get<JobState<J>>(BACKUP_KEY);
  const around: AroundStep = source.around ?? ((_step, _job, run) => run());

  const newJob = (now: number, base: Pick<JobBase, 'manual' | 'slot' | 'attempt'>): J =>
    ({
      ...base,
      prefix: `${BACKUP_ROOT}${timestamp(now).replaceAll(':', '')}/`,
      started_at: now,
      next_at: now,
      errors: 0,
      ...source.start(),
    }) as J;

  /** One step of `job`: its counts when it finished, null while it goes on. `state.job` is null once the job ended. */
  async function step(
    storage: BackupStorage,
    bucket: R2Bucket,
    { state, job, now }: Omit<FinishRun<J>, 'pinned' | 'storage'>,
  ): Promise<Record<string, number> | null> {
    const name = source.planned(job) && source.exported(job) ? 'finish' : 'export';
    let counts: Record<string, number> | null = null;
    try {
      await around(name, job.prefix.slice(BACKUP_ROOT.length, -1), async () => {
        if (name === 'export') return source.step(job, storage, bucket);
        const pinned = provenBackup(drillRecord(storage.kv));
        counts = await finish(source, bucket, { storage, state, job, now, pinned });
      });
      job.errors = 0;
      job.next_at = now + BACKUP_CONTINUE_MS;
      return counts;
    } catch (error) {
      // The source or R2 failed (or a bug): the step runs again from the parts stored so far.
      job.errors += 1;
      job.next_at = now + BACKUP_ERROR_RETRY_MS;
      backupLog({ error: error instanceof Error ? error.name : 'unknown', step: name, errors: job.errors });
      if (job.errors >= BACKUP_MAX_ERRORS) fail(source, state, job, 'storage_error');
      return null;
    }
  }

  /** The clock left a scheduled job unfinished: its time was up, or a newer scheduled time took its place. */
  function endAbandoned(storage: BackupStorage, state: JobState<J>): void {
    const { job } = state;
    if (job?.slot === undefined) return;
    fail(source, state, job, source.clock(storage.kv).slot(job.slot)?.code || 'job_timeout');
  }

  /** A release resumes the saved step. A different scheduled time or a new try starts over. */
  async function scheduledStep(
    storage: BackupStorage,
    bucket: R2Bucket,
    now: number,
    slot: BackupSlot,
  ): Promise<BackupProgress> {
    const state = read(storage) ?? newState<J>();
    let { job } = state;
    if (job?.slot !== slot.at || job.attempt !== slot.tries) {
      if (source.empty(storage)) return { done: {} };
      endAbandoned(storage, state);
      state.since ??= now;
      job = state.job = newJob(now, { slot: slot.at, attempt: slot.tries });
      // Stored before the step's first await: a manual start meanwhile finds this job running, and never overwrites it.
      storage.kv.put(BACKUP_KEY, state);
    }
    const counts = await step(storage, bucket, { state, job, now });
    storage.kv.put(BACKUP_KEY, state);
    if (counts) return { done: counts };
    return state.job ? { next: job.next_at } : { failed: state.error_code };
  }

  return {
    format: source.format,
    families: source.families,
    evidence: source.evidence ?? false,
    backupStatus: (storage, bucket) => backupStatus(storage, bucket, source.clock),
    manualFacts(storage, bucket) {
      const state = read(storage);
      return {
        configured: bucket !== undefined,
        get empty() {
          return source.empty(storage);
        },
        active: !!state?.job,
        lastComplete: state?.last_backup_at ?? null,
      };
    },
    jobReport: (storage, now) => source.clock(storage.kv).report(now),
    startManual(storage, runId, now) {
      const state = read(storage) ?? newState<J>();
      if (state.job) throw new Error('backup_busy');
      state.since ??= now;
      state.job = newJob(now, { manual: runId });
      storage.kv.put(BACKUP_KEY, state);
    },
    startOver(storage, now) {
      storage.kv.delete(BACKUP_KEY);
      source.clock(storage.kv).owe(now);
    },
    manualProgress(storage, runId) {
      const job = read(storage)?.job;
      if (job?.manual !== runId) return null;
      return source.planned(job) ? 'running' : 'queued';
    },
    async runBackup(storage, bound, now, ended) {
      if (!bound) return;
      const bucket = limitedBucket(bound);
      const manual = read(storage);
      if (manual?.job?.manual !== undefined) {
        const { job } = manual;
        if (job.next_at > now) return;
        const counts = await step(storage, bucket, { state: manual, job, now });
        storage.transactionSync(() => {
          storage.kv.put(BACKUP_KEY, manual);
          if (manual.job) return;
          const code = counts ? null : manual.error_code;
          ended?.({ runId: job.manual ?? '', succeeded: counts !== null, code, counters: counts ?? {} });
        });
        return;
      }
      const clock = source.clock(storage.kv);
      await clock.look(now, (slot) => scheduledStep(storage, bucket, now, slot));
      const state = read(storage);
      if (state?.job?.slot === undefined || clock.slot(state.job.slot)?.state === 'running') return;
      endAbandoned(storage, state);
      storage.kv.put(BACKUP_KEY, state);
    },
  };
}
