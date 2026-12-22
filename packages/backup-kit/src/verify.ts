/**
 * Reading an app's newest complete backup back from its own bucket and checking every part against its manifest: the
 * steps of the ops.catalog.v1 operation `backup_verify` that Home, Personal MCP and Tasks took the same way. It creates
 * and deletes nothing, and no content leaves it: what it reports is counts and codes.
 *
 * The app keeps the run: which backup it checks (fixed when the run starts), where its progress lives, when its steps
 * come (its Alarm, never while a backup job runs) and how its end reaches the run ledger. Each step reads the manifest
 * again (`readParts`: at most MAX_MANIFEST_BYTES, the app's format, each family's rows and bytes the sums of its
 * parts, at most MAX_PARTS parts) and checks the next parts (`verifyStep`: up to PARTS_PER_STEP of them, or STEP_BYTES,
 * at least one): a part must exist, have the manifest's size and SHA-256, and gunzip to the manifest's number of rows,
 * one line each. Every part is checked even after a problem; the problems are counted by code and the first one is the
 * run's. A step that R2 failed rejects; the app tries it again VERIFY_RETRY_MS later and ends the run `storage_error`
 * after VERIFY_ERRORS in a row.
 */

/** A manifest's file name under its backup's prefix. */
export const MANIFEST = 'manifest.json';
/** A manifest of more parts than this is not checked part by part (`too_many_parts`). */
export const MAX_PARTS = 10_000;
/** Parts a step reads at most, and their bytes (by the manifest; a step reads at least one part). */
export const PARTS_PER_STEP = 20;
export const STEP_BYTES = 16_777_216; // 16 MiB (literals: write.ts's constants say why)
/** A manifest larger than this is not read: 10,000 parts take about 2 MiB. */
export const MAX_MANIFEST_BYTES = 8_388_608; // 8 MiB
/** While a run checks, the next step comes this soon; after a failed step, VERIFY_RETRY_MS. */
export const CONTINUE_MS = 1000;
export const VERIFY_RETRY_MS = 60_000;
/** Failed steps in a row that end a run with `storage_error`. */
export const VERIFY_ERRORS = 3;

/** One part a manifest names: its key, rows (lines) and gzip bytes, and their SHA-256. */
export interface CheckedPart {
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}

export interface VerifyCounters {
  parts: number;
  rows: number;
  bytes: number;
  failed_parts: number;
}

/** A run's way through a backup's parts, kept by the app between steps. */
export interface VerifyProgress {
  counters: VerifyCounters;
  /** Problems found, by code. */
  failures: Record<string, number>;
  /** The first problem found; null while none. */
  code: string | null;
  /** The manifest's next part to check. */
  offset: number;
}

/** A run's progress before its first step. */
export function startProgress(): VerifyProgress {
  return { counters: { parts: 0, rows: 0, bytes: 0, failed_parts: 0 }, failures: {}, code: null, offset: 0 };
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * The parts of `families` (a list of `{ rows, bytes, parts: [{ key, rows, bytes, sha256 }] }`: an app's tables, its KV
 * keys) in order, or what is wrong: `manifest_invalid` when it is not such a list, a part's key is not under `prefix`,
 * or a family's rows or bytes are not its parts' sums; `too_many_parts` past MAX_PARTS.
 */
export function checkedParts(families: unknown, prefix: string): CheckedPart[] | 'manifest_invalid' | 'too_many_parts' {
  if (!Array.isArray(families)) return 'manifest_invalid';
  const parts: CheckedPart[] = [];
  for (const family of families as unknown[]) {
    if (!isRecord(family) || !isCount(family.rows) || !isCount(family.bytes) || !Array.isArray(family.parts))
      return 'manifest_invalid';
    let rows = 0;
    let bytes = 0;
    for (const part of family.parts as unknown[]) {
      if (!isRecord(part) || typeof part.key !== 'string' || !part.key.startsWith(prefix)) return 'manifest_invalid';
      if (!isCount(part.rows) || !isCount(part.bytes)) return 'manifest_invalid';
      if (typeof part.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(part.sha256)) return 'manifest_invalid';
      if (parts.length === MAX_PARTS) return 'too_many_parts';
      parts.push({ key: part.key, rows: part.rows, bytes: part.bytes, sha256: part.sha256 });
      rows += part.rows;
      bytes += part.bytes;
    }
    if (rows !== family.rows || bytes !== family.bytes) return 'manifest_invalid';
  }
  return parts;
}

/** How an app's manifest of its `format` lists its families; undefined when it does not. */
export type Families = (manifest: Record<string, unknown>) => unknown;

/**
 * The parts a manifest's `text` names under `prefix`, or what is wrong with it: `manifest_invalid` (not JSON of
 * `format`, or unsound), `too_many_parts`.
 */
export function manifestParts(
  text: string,
  prefix: string,
  format: string,
  families: Families,
): CheckedPart[] | 'manifest_invalid' | 'too_many_parts' {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return 'manifest_invalid';
  }
  if (!isRecord(manifest) || manifest.format !== format) return 'manifest_invalid';
  return checkedParts(families(manifest), prefix);
}

/**
 * The parts of the backup under `prefix` as its manifest names them, or the code of what is wrong with it:
 * `manifest_missing`, `manifest_invalid` (too large, not JSON of `format`, or unsound), `too_many_parts`. A failed read
 * rejects.
 */
export async function readParts(
  bucket: R2Bucket,
  prefix: string,
  format: string,
  families: Families,
): Promise<CheckedPart[] | string> {
  const object = await bucket.get(prefix + MANIFEST);
  if (object === null) return 'manifest_missing';
  if (object.size > MAX_MANIFEST_BYTES) {
    await object.body.cancel();
    return 'manifest_invalid';
  }
  return manifestParts(await object.text(), prefix, format, families);
}

export async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** The lines of a gzip part (one row each: a row's JSON never holds a raw newline). */
export async function gzipLines(data: Uint8Array<ArrayBuffer>): Promise<number> {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let lines = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return lines;
    for (let index = value.indexOf(10); index !== -1; index = value.indexOf(10, index + 1)) lines += 1;
  }
}

/**
 * What is wrong with a stored part, or null: `part_missing`, `sha256_mismatch` (another size, which is not read: it
 * could be far larger than a step's bound, or other bytes), `rows_mismatch` (another number of lines, or not gzip). A
 * failed read rejects.
 */
export async function checkPart(bucket: R2Bucket, part: CheckedPart): Promise<string | null> {
  const object = await bucket.get(part.key);
  if (!object) return 'part_missing';
  if (object.size !== part.bytes) {
    await object.body.cancel();
    return 'sha256_mismatch';
  }
  const data = new Uint8Array(await object.arrayBuffer());
  if ((await sha256Hex(data)) !== part.sha256) return 'sha256_mismatch';
  try {
    return (await gzipLines(data)) === part.rows ? null : 'rows_mismatch';
  } catch {
    return 'rows_mismatch';
  }
}

/**
 * One step: checks the parts from `progress.offset`, up to PARTS_PER_STEP or STEP_BYTES of them (at least one), and
 * counts them into `progress`. True once every part is checked. A failed read rejects, keeping the parts checked
 * before it.
 */
export async function verifyStep(
  bucket: R2Bucket,
  parts: readonly CheckedPart[],
  progress: VerifyProgress,
): Promise<boolean> {
  let budget = STEP_BYTES;
  for (let checked = 0; checked < PARTS_PER_STEP; checked += 1) {
    const part = parts[progress.offset];
    if (part === undefined || (checked > 0 && part.bytes > budget)) break;
    const problem = await checkPart(bucket, part);
    progress.counters.parts += 1;
    progress.counters.rows += part.rows;
    progress.counters.bytes += part.bytes;
    if (problem !== null) {
      progress.counters.failed_parts += 1;
      progress.failures[problem] = (progress.failures[problem] ?? 0) + 1;
      progress.code ??= problem;
    }
    budget -= part.bytes;
    progress.offset += 1;
  }
  return progress.offset >= parts.length;
}

/**
 * A run's problems and code at its end: as its parts were found when `stopped` is null, or with `stopped` (a problem
 * that ended it: the manifest's, `storage_error`, `backup_unconfigured`) counted too and the run's code unless a part
 * failed first.
 */
export function verifyEnd(
  progress: VerifyProgress,
  stopped: string | null,
): { failures: Record<string, number>; code: string | null } {
  const failures =
    stopped === null ? progress.failures : { ...progress.failures, [stopped]: (progress.failures[stopped] ?? 0) + 1 };
  return { failures, code: progress.code ?? stopped };
}

/** The last verification as an app's Ops reports it (`verifyOps`). */
export interface VerifiedBackup {
  /** When the run ended (ms). */
  finished_at: number;
  /** When the backup it checked completed (ms). */
  backup_at: number;
  code: string | null;
  failures: Record<string, number>;
}

/**
 * Ops' view of the last verification: the counters backup_verify_at_ms (when it ended), backup_verify_ok (1 passed, 0
 * failed) and backup_verify_backup_at_ms (when the backup it checked completed), and while it failed the signal
 * backup_verify_failed at `severity` (the app's warning) with each problem's count by its code. Nothing before the
 * first verification ends.
 */
export function verifyOps<S>(last: VerifiedBackup | null, severity: S) {
  const counters: Record<string, number> = {};
  const signals: { code: 'backup_verify_failed'; severity: S; metrics: Record<string, number> }[] = [];
  if (!last) return { counters, signals };
  counters.backup_verify_at_ms = last.finished_at;
  counters.backup_verify_ok = last.code === null ? 1 : 0;
  counters.backup_verify_backup_at_ms = last.backup_at;
  if (last.code !== null) signals.push({ code: 'backup_verify_failed', severity, metrics: { ...last.failures } });
  return { counters, signals };
}
