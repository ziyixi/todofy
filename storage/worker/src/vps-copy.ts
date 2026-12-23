/**
 * The second copy of the VPS's backups (docs/vps-backup.md "The second copy"). The daily `platform-backup` job writes
 * Newsletter's database and the release ledger into the Dropbox namespace `vps-copies` (vps-backup.ts); once a batch
 * commits a backup's manifest, StorageState's Alarm copies that backup into its own R2 bucket `storage-backups`, so the
 * VPS's backups live with two providers, as every Worker app's do (its R2 bucket and its copy in Dropbox):
 *
 *   vps-copies/backups/<job start>/<database>/<table>/<n>.ndjson.gz  each part the manifest names, under the same key
 *   vps-copies/backups/<job start>/manifest.json                     written after every part: a prefix without it is
 *                                                                     incomplete
 *
 * A copy plans the newest complete backup in `vps-copies` (the drill's reader, drill.ts dropboxSource) and copies its
 * parts in bounded steps, one Alarm invocation each, from where the last step stopped; each step reads the manifest
 * again and checks it is the one planned. A part streams from Dropbox into R2, never held whole: its size and SHA-256
 * must be the manifest's (counted as it passes, and R2 checks the SHA-256 itself before it stores the object). The
 * manifest goes last. Then all but the newest COPY_KEEP complete copies are deleted, with every incomplete one older
 * than them; nothing in Dropbox is ever changed. A failed step is tried again later from the same part (ERROR_RETRY_MS,
 * doubling up to RETRY_MAX_MS); a new commit starts the next copy at once.
 *
 * Ops reports `vps_copy_age_hours` (hours since the newest copy completed) and the warning `vps_copy_stale`: a newer
 * backup committed and the last copy (or, before the first, the first commit this object saw) is older than
 * COPY_STALE_MS. A VPS job that stops writing is `vps_backup_stale`, not this.
 * Only the Alarm calls R2. Logs carry prefixes, counts and codes only.
 */
import { DependencyTimeout } from '@ziyixi/worker-kit/dependency';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  DrillFailure,
  drillState,
  manifestOf,
  MANIFEST,
  MAX_MANIFEST_BYTES,
  measured,
  provenBackup,
  readBounded,
  type DrillReason,
  type DrillSource,
  type PlanPart,
} from './drill.ts';
import { hex } from './keys.ts';
import { VPS_APP } from './vps-backup.ts';

/** The copies' place in the bucket, beside Storage's own `backups/` and `latest.json`. */
export const COPY_ROOT = 'vps-copies/';
export const COPY_KEY = 'vps_copy';
const DAY_MS = 86_400_000;
/** How often the job looks for a backup it has not copied when no commit told it: a lost commit is caught a day later. */
export const CHECK_MS = DAY_MS;
/** vps_copy_stale once a newer backup waited this long: three missed days. */
export const COPY_STALE_MS = 3 * DAY_MS;
export const COPY_KEEP = 7;
/** A step copies at most this many parts, or this many of their bytes by the manifest (at least one part). */
export const COPY_STEP_PARTS = 16;
export const COPY_STEP_BYTES = 64 << 20;
export const ERROR_RETRY_MS = 60_000;
export const RETRY_MAX_MS = 6 * 3_600_000;
const MAX_LIST_PAGES = 10;
/** Reasons a failed step keeps its plan for: the provider, or a part's bytes (the next try reads the part again). */
const KEEP_RUN: ReadonlySet<DrillReason> = new Set<DrillReason>(['provider_error', 'size_mismatch', 'sha256_mismatch']);

export interface CopyRun {
  readonly prefix: string;
  /** The planned manifest's SHA-256: each step checks it read the same one. */
  readonly manifest_sha256: string;
  readonly parts: number;
  next: number;
}

export interface VpsCopyState {
  /** When this object first saw a committed VPS backup: the stale clock's start before the first copy. */
  readonly since: number;
  /** When the newest copy completed, and its prefix; null before the first. */
  at: number | null;
  copied: string | null;
  run: CopyRun | null;
  errors: number;
  due: number;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
/** The R2 calls the copy makes; it never reads a put's answer. */
export type CopyBucket = Pick<R2Bucket, 'list' | 'delete'> & {
  put(key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions): Promise<unknown>;
};

const log = (fields: Record<string, unknown>) => {
  console.log(JSON.stringify({ event: 'vps_copy', ...fields }));
};

export function copyState(kv: Pick<Kv, 'get'>): VpsCopyState | null {
  return kv.get<VpsCopyState>(COPY_KEY) ?? null;
}

/** A committed VPS backup (or one found at start): the next copy is due at once; the first starts the stale clock. */
export function copyWanted(kv: Kv, now: number): void {
  const state = copyState(kv);
  kv.put(
    COPY_KEY,
    state === null
      ? ({ since: now, at: null, copied: null, run: null, errors: 0, due: now } satisfies VpsCopyState)
      : { ...state, due: Math.min(state.due, now) },
  );
}

export function copyDue(state: VpsCopyState | null): number {
  return state?.due ?? Infinity;
}

/** The delay before the `errors`-th retry in a row. */
export function retryDelay(errors: number): number {
  return Math.min(ERROR_RETRY_MS * 2 ** Math.max(errors - 1, 0), RETRY_MAX_MS);
}

/** One part from Dropbox into R2, streamed: its size and SHA-256 are counted as it passes, and R2 checks the SHA-256. */
export async function copyPart(
  source: Pick<DrillSource, 'open'>,
  bucket: Pick<CopyBucket, 'put'>,
  part: Pick<PlanPart, 'key' | 'bytes' | 'sha256'>,
  target: string,
  contentType: string,
): Promise<void> {
  const body = await source.open(part.key);
  if (body === null) throw new DrillFailure('part_missing');
  const counted = measured(body, part);
  const fixed = new FixedLengthStream(part.bytes);
  const stop = new AbortController();
  const pumping = counted.stream.pipeTo(fixed.writable, { signal: stop.signal });
  try {
    await bucket.put(target, fixed.readable, {
      sha256: part.sha256,
      httpMetadata: { contentType },
    });
  } catch (error) {
    if (error instanceof DependencyTimeout) {
      // Without a reader workerd may never settle the pipe or its digest, even after abort.
      void pumping.catch(() => undefined);
      stop.abort(error);
      throw error;
    }
    await pumping.catch(() => undefined);
    // The body's own failure says why: too many bytes, or the provider; otherwise R2 refused (fewer bytes, another hash).
    const failure = counted.failure();
    if (failure !== null) throw failure;
    await counted.checked();
    throw error;
  }
  await pumping;
  await counted.checked();
}

/** The planned manifest's bytes and parts, read again; DrillFailure `manifest_invalid` when it changed. */
async function plannedManifest(source: DrillSource, run: CopyRun): Promise<{ bytes: Uint8Array; parts: PlanPart[] }> {
  const body = await source.open(run.prefix + MANIFEST);
  if (body === null) throw new DrillFailure('part_missing');
  const bytes = await readBounded(body, MAX_MANIFEST_BYTES);
  if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== run.manifest_sha256)
    throw new DrillFailure('manifest_invalid');
  return { bytes, parts: manifestOf(bytes, run.prefix).parts };
}

/**
 * Every complete copy but the newest COPY_KEEP and the drill-proven copy `pinned` (a `backups/<start>/` prefix, kept
 * alongside COPY_KEEP so failed drills never lose the last proven copy), and every incomplete one older than the newest
 * complete. One listing finds both, so the cleanup costs a few R2 calls however many copies there are.
 */
export async function copyRetention(bucket: CopyBucket, pinned?: string): Promise<string[]> {
  const root = COPY_ROOT + 'backups/';
  const keys = new Map<string, string[]>();
  const complete = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_LIST_PAGES) throw new Error('Too many objects under the copies');
    const listed = await bucket.list({ prefix: root, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const { key } of listed.objects) {
      const end = key.indexOf('/', root.length);
      if (end < 0) continue;
      const prefix = key.slice(0, end + 1);
      keys.set(prefix, [...(keys.get(prefix) ?? []), key]);
      if (key === prefix + MANIFEST) complete.add(prefix);
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  const newest = [...complete].sort().reverse();
  const kept = new Set([...newest.slice(0, COPY_KEEP), ...(pinned === undefined ? [] : [COPY_ROOT + pinned])]);
  const doomed = [...keys].filter(([prefix]) => !kept.has(prefix) && newest[0] !== undefined && prefix < newest[0]);
  const deleted = doomed.flatMap(([, objects]) => objects);
  for (let index = 0; index < deleted.length; index += 1000) await bucket.delete(deleted.slice(index, index + 1000));
  return doomed.map(([prefix]) => prefix.slice(COPY_ROOT.length));
}

/**
 * One copy step at `now`: plan the newest backup not copied yet, copy its next parts, or write its manifest and
 * finish. The caller arms the Alarm for copyDue().
 */
export async function copyStep(
  deps: { readonly kv: Kv; readonly source: DrillSource; readonly bucket: CopyBucket },
  now: number,
): Promise<void> {
  const state = copyState(deps.kv);
  if (state === null || state.due > now) return;
  const save = () => {
    deps.kv.put(COPY_KEY, state);
  };
  try {
    if (state.run === null) {
      const newest = await deps.source.newest();
      if (newest === null || newest.backup === state.copied) {
        state.errors = 0;
        state.due = now + CHECK_MS;
        return;
      }
      if (newest.manifest.byteLength > MAX_MANIFEST_BYTES) throw new DrillFailure('too_large');
      const parts = manifestOf(newest.manifest, newest.backup).parts.length;
      state.run = {
        prefix: newest.backup,
        manifest_sha256: hex(await crypto.subtle.digest('SHA-256', newest.manifest)),
        parts,
        next: 0,
      };
    }
    const run = state.run;
    const { bytes, parts } = await plannedManifest(deps.source, run);
    let size = 0;
    for (let taken = 0; taken < COPY_STEP_PARTS; taken++) {
      const part = parts[run.next];
      if (part === undefined || (taken > 0 && size + part.bytes > COPY_STEP_BYTES)) break;
      await copyPart(deps.source, deps.bucket, part, COPY_ROOT + part.key, 'application/gzip');
      size += part.bytes;
      run.next += 1;
      save();
    }
    state.errors = 0;
    // Continue at once; the Alarm keeps CONTINUE_MS between invocations.
    state.due = now;
    if (run.next < parts.length) return;
    await deps.bucket.put(COPY_ROOT + run.prefix + MANIFEST, bytes, {
      sha256: run.manifest_sha256,
      httpMetadata: { contentType: 'application/json' },
    });
    state.at = now;
    state.copied = run.prefix;
    state.run = null;
    log({ copied: run.prefix, parts: parts.length });
    try {
      const pinned = provenBackup(drillState(deps.kv), VPS_APP);
      for (const prefix of await copyRetention(deps.bucket, pinned)) log({ deleted: prefix });
    } catch (error) {
      // The copy is complete; the next one retries the cleanup.
      log({ retention_error: error instanceof Error ? error.name : 'unknown' });
    }
  } catch (error) {
    const reason: DrillReason = error instanceof DrillFailure ? error.reason : 'provider_error';
    // A part that differs from its manifest is tried again from there; any other finding plans again. Every failure
    // waits before the next try.
    if (!KEEP_RUN.has(reason)) state.run = null;
    state.errors += 1;
    state.due = now + retryDelay(state.errors);
    log({ failed: reason, ...(state.run === null ? {} : { prefix: state.run.prefix, next: state.run.next }) });
  } finally {
    save();
  }
}

/**
 * ops-v1: `vps_copy_age_hours` once a copy completed, and `vps_copy_stale` (warning, metric `has_copy`) once the newest
 * committed backup (`committed`, vps-backup.ts) is newer than the last copy and that copy is older than COPY_STALE_MS.
 */
export function copyOps(state: VpsCopyState | null, committed: number | null, now: number) {
  const counters: Record<string, number> = {};
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  if (state === null) return { counters, signals };
  if (state.at !== null) counters.vps_copy_age_hours = Math.max(Math.floor((now - state.at) / 3_600_000), 0);
  const last = state.at ?? state.since;
  if (committed !== null && committed > last && now - last > COPY_STALE_MS) {
    signals.push({
      code: 'vps_copy_stale',
      severity: Severity.WARNING,
      metrics: { has_copy: state.at === null ? 0 : 1 },
    });
  }
  return { counters, signals };
}
