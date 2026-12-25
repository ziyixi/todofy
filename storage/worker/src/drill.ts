/**
 * Restore drills (docs/restore-drill.md): once every DRILL_INTERVAL_MS per app, StorageState's Alarm restores the newest
 * complete backup of each app whose second copy it holds (BACKUP_OBJECT_CALLERS, `<app>-copies` in Dropbox) into an
 * empty scratch database and checks it against the backup's manifest. Storage's own backup is drilled by its own restore
 * instead (restore.ts, @ziyixi/backup-kit drill.ts); drillOps reports both.
 *
 * A drill reads the newest `backups/<job start>/` whose manifest is there and plans every table the manifest names (the
 * apps' formats share one shape: a `tables` list, at the top or under the one key that holds it, each with its columns
 * and parts of `{key, rows, bytes, sha256}`, plus Personal MCP's `kv` family of `[key, value]` rows). Then it loads the
 * parts in bounded steps, one Alarm invocation each, from where the last step stopped; each step reads the manifest
 * again and checks it is the one planned. A part is streamed, never held whole: its bytes are counted and hashed as
 * they pass, gunzipped and split into rows (one JSON array per line, every row as wide as the table's columns; values
 * are null, numbers, strings, `{"blob": base64}`, `{"base64": base64}` or `{"real": "Infinity"}`) that go into the
 * scratch database in batches; at its end its size, SHA-256 and row count must be the manifest's. When every part is
 * in, each table's row count must equal the manifest's and SQLite's quick_check must pass; then the scratch is wiped.
 * A copy without such folders may hold native snapshots instead (Mail Hero's, drill-snapshot.ts): the newest complete
 * one's files are each read through and checked against their size and SHA-256 (CHECK_ONLY parts), loading nothing.
 *
 * The scratch is a second StorageState object (SCRATCH_NAME), which runs no Alarm and answers only the drill's calls
 * (state.ts): its tables are `drill_t<n>` with untyped columns, so a drill checks the data, not each app's schema or
 * restore code (each app's own tests restore into its real schema). No backup and no copy is changed; the drill only
 * reads. Logs and the status carry app ids, counts and codes, never row content.
 */
import { readCapped } from '@ziyixi/proto/read-capped';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { evidenceFiles } from './drill-evidence.ts';
import {
  fileNames,
  folderNames,
  isCount,
  isRecord,
  newestSnapshot,
  SNAPSHOT_FORMAT,
  snapshotFiles,
} from './drill-snapshot.ts';
import { inTime, type Dropbox } from './dropbox.ts';
import { providerPath, providerRoot } from './keys.ts';
import { KV_BASE_MANIFEST, KV_MANIFEST_FORMAT, parseKvManifest } from './kv-backup.ts';
import { SIGNALS } from './signals.ts';
import type { SignalFacts } from '@ziyixi/ops-kit';

const DAY_MS = 86_400_000;
/**
 * A passed drill is repeated after this long; a failed one after DRILL_RETRY_MS, or at the first step of a newer
 * deployment (its BUILD_SHA), so the release of a fix proves it at once instead of a day later.
 */
export const DRILL_INTERVAL_MS = 30 * DAY_MS;
export const DRILL_RETRY_MS = DAY_MS;
/** restore_drill_stale: no passed drill for this long (counted from the app's first drill while none has passed). */
export const DRILL_STALE_MS = 35 * DAY_MS;
/** A new app's drill waits this long for the first complete backup, as backup_stale does; then restore_drill_stale. */
export const FIRST_BACKUP_MS = 3 * DAY_MS;
/** The second copies a drill leaves out: the private application drills its own repository every month. */
export const DRILL_EXCLUDED: ReadonlySet<string> = new Set(['private-backup']);
/**
 * Apps that run and report their own monthly restore drill (`[platform.restore_drill] by = "self"`): Storage still
 * drills their second copies and emits `restore_drill_failed` / `restore_drill_stale`, while skipping their per-app
 * age counter so Storage's status stays within ops-v1's 32-counter cap.
 */
export const SELF_DRILLED: ReadonlySet<string> = new Set(['mailsort', 'personal-mcp', 'watch']);
/** Storage itself: its own backup's drill (restore.ts) counts as this app in drillOps. */
export const SELF = 'storage';
export const SCRATCH_NAME = 'restore-drill';
export const DRILL_KEY = 'restore_drill';
export const MANIFEST = 'manifest.json';
/** A step reads at most this many parts, or this many of their bytes by the manifest (at least one part). */
export const STEP_PARTS = 20;
export const STEP_BYTES = 8 << 20;
/** A larger backup is not drilled (`too_large`): the scratch's writes stay a small share of the account's. */
export const MAX_PARTS = 10_000;
export const MAX_ROWS = 5_000_000;
export const MAX_TABLES = 64;
/** SQLite in a Durable Object takes at most 100 columns a table and 100 bound parameters a statement. */
export const MAX_WIDTH = 100;
export const MAX_MANIFEST_BYTES = 8 << 20;
export const MAX_PART_BYTES = 32 << 20;
/** A part's text once gunzipped, in UTF-16 code units. */
export const MAX_TEXT = 128 << 20;
/** One scratch call inserts at most this many rows, or about this much of their text. */
export const LOAD_ROWS = 2000;
export const LOAD_TEXT = 1 << 20;
export const CONTINUE_MS = 1000;
export const ERROR_RETRY_MS = 60_000;
export const MAX_ERRORS = 3;
const PREFIX = /^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KV_FAMILY = '__kv';
/** How many of the newest backup folders a drill tries for a manifest. */
const NEWEST_TRIES = 3;
/** A part's table for a file a drill only checks (size and SHA-256), loading nothing: a snapshot's, or a shared one. */
export const CHECK_ONLY = -1;
/**
 * Only this many apps get their own counter: with the status's 15 others (ops-status.ts) that is ops-v1's 32. Home reads
 * each app's age as the proof that its drill runs, so a test keeps the deployed copies within it.
 */
export const MAX_APP_COUNTERS = 17;

export type DrillReason =
  | 'no_backup'
  | 'manifest_invalid'
  | 'manifest_changed'
  | 'format_unsupported'
  | 'too_large'
  | 'part_missing'
  | 'size_mismatch'
  | 'sha256_mismatch'
  | 'gzip_invalid'
  | 'rows_mismatch'
  | 'row_invalid'
  | 'count_mismatch'
  | 'integrity_failed'
  | 'provider_error'
  | 'scratch_error';
/**
 * Reasons that say the drill could not run, not that the backup is wrong: no restore_drill_failed, only a retry, and a
 * finding of the drill before it stays.
 */
export const INCONCLUSIVE: ReadonlySet<DrillReason> = new Set<DrillReason>(['provider_error', 'scratch_error']);

export interface PlanTable {
  /** The manifest's table name (or `__kv`), kept for the log only. */
  readonly name: string;
  readonly width: number;
  readonly rows: number;
  /** Personal MCP's KV family: `[key, any JSON value]`, loaded as the key and the value's JSON text. */
  readonly kv?: true;
}
export interface PlanPart {
  readonly table: number;
  readonly key: string;
  readonly rows: number;
  readonly bytes: number;
  readonly sha256: string;
}
export interface DrillJob {
  readonly app: string;
  readonly backup: string;
  /** The planned manifest's SHA-256: each step checks it read the same one. */
  readonly manifest_sha256: string;
  readonly started_at: number;
  readonly tables: readonly PlanTable[];
  readonly parts: number;
  next: number;
  errors: number;
  due: number;
  bytes: number;
}
export interface DrillResult {
  readonly at: number;
  readonly ok: boolean;
  readonly reason: DrillReason | null;
  /** When the app was first drilled; absent from a result kept before this was recorded. */
  readonly first_at?: number;
  /** The last passed drill, kept through failed ones. */
  readonly ok_at: number | null;
  /** The backup the last passed drill proved, kept through failed ones. */
  readonly ok_backup?: string | null;
  readonly backup: string | null;
  readonly tables: number;
  readonly rows: number;
  readonly parts: number;
  readonly bytes: number;
  readonly duration_ms: number;
  /** The deployment (BUILD_SHA) that ran it; absent from a result kept before deployments were recorded. */
  readonly build?: string | null;
}
export interface DrillState {
  /** When drills began on this object: restore_drill_stale counts from here while an app has had no drill. */
  readonly since: number;
  job: DrillJob | null;
  apps: Record<string, DrillResult>;
}

/** Where a drill reads one app's backups. Both methods throw on a provider failure. */
export interface DrillSource {
  /** The newest complete backup's prefix and its manifest's bytes; null when there is none. */
  newest(): Promise<{ readonly backup: string; readonly manifest: Uint8Array } | null>;
  /** An object's body, or null when it is absent. */
  open(key: string): Promise<ReadableStream<Uint8Array> | null>;
}

/** The scratch database (a second StorageState, state.ts), over RPC. */
export interface Scratch {
  drillReset(): Promise<void>;
  /** Inserts the rows into table `table` (`width` untyped columns) and answers the rows it now holds. */
  drillLoad(table: number, width: number, rows: unknown[][]): Promise<number>;
  /** Keeps the first `rows` rows of table `table` (a fresh table's rowids are 1..n): a part that failed mid-read. */
  drillTrim(table: number, rows: number): Promise<void>;
  /** SQLite's quick_check: `ok`, `failed`, or `unsupported` where the runtime refuses the pragma. */
  drillCheck(): Promise<string>;
  drillWipe(): Promise<void>;
}

export class DrillFailure extends Error {
  readonly reason: DrillReason;
  constructor(reason: DrillReason) {
    super(reason);
    this.reason = reason;
  }
}

const reasonOf = (error: unknown, otherwise: DrillReason): DrillReason =>
  error instanceof DrillFailure ? error.reason : otherwise;
const hexOf = (digest: ArrayBuffer): string =>
  Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');

export function drillState(kv: Pick<DurableObjectStorage['kv'], 'get'>): DrillState | null {
  return kv.get<DrillState>(DRILL_KEY) ?? null;
}

/** The backup prefix the newest passed drill proved for `app`, or undefined before any drill passed. */
export function provenBackup(state: DrillState | null, app: string): string | undefined {
  const result = state?.apps[app];
  if (result === undefined) return undefined;
  const backup = result.ok_backup !== undefined ? result.ok_backup : result.ok ? result.backup : null;
  return backup ?? undefined;
}

/** The apps drilled here: every second copy but the excluded ones, and any `extra` copy (the VPS's, vps-backup.ts). */
export function drilledApps(callers: ReadonlyMap<string, string>, extra: readonly string[] = []): string[] {
  return [...new Set([...callers.keys(), ...extra])].filter((app) => !DRILL_EXCLUDED.has(app)).sort();
}

/** When `result`'s app is drilled next under deployment `build` (null: unknown, so a failure waits its day). */
function nextAt(result: DrillResult | undefined, build: string | null): number {
  if (result === undefined) return -Infinity;
  if (result.ok) return result.at + DRILL_INTERVAL_MS;
  if (build !== null && (result.build ?? null) !== build) return result.at;
  return result.at + DRILL_RETRY_MS;
}

/** When the next drill step or drill is due: Infinity without a job and without apps. */
export function drillDue(
  state: DrillState | null,
  apps: readonly string[],
  now: number,
  build: string | null = null,
): number {
  if (state !== null && state.job !== null) return state.job.due;
  if (apps.length === 0) return Infinity;
  if (state === null) return now;
  return Math.max(Math.min(...apps.map((app) => nextAt(state.apps[app], build))), now);
}

/** The app whose drill is due first at `now`, or null. */
function dueApp(state: DrillState, apps: readonly string[], now: number, build: string | null): string | null {
  let found: string | null = null;
  let foundAt = Infinity;
  for (const app of apps) {
    const at = nextAt(state.apps[app], build);
    if (at <= now && at < foundAt) {
      found = app;
      foundAt = at;
    }
  }
  return found;
}

/** One table of a manifest, or its kv family, before its parts are checked. */
interface Family {
  readonly name: string;
  readonly width: number;
  readonly kv: boolean;
  readonly rows: unknown;
  readonly parts: unknown;
}

/** The families a manifest names: its tables in order (at the top or under the one key that holds them), then kv. */
function familiesOf(manifest: unknown): Family[] {
  if (
    !isRecord(manifest) ||
    typeof manifest.format !== 'string' ||
    !/^[a-z][a-z0-9-]{0,47}-v\d+$/.test(manifest.format)
  ) {
    throw new DrillFailure('manifest_invalid');
  }
  let list: unknown = manifest.tables;
  if (list === undefined) {
    const nested = Object.values(manifest).filter((value) => isRecord(value) && Array.isArray(value.tables));
    if (nested.length !== 1) throw new DrillFailure('format_unsupported');
    list = (nested[0] as Record<string, unknown>).tables;
  }
  if (!Array.isArray(list)) throw new DrillFailure('format_unsupported');
  const families: Family[] = [];
  for (const table of list as unknown[]) {
    if (
      !isRecord(table) ||
      typeof table.name !== 'string' ||
      table.name.length === 0 ||
      table.name.length > 128 ||
      !Array.isArray(table.columns) ||
      table.columns.length === 0 ||
      table.columns.some((column) => typeof column !== 'string')
    ) {
      throw new DrillFailure('manifest_invalid');
    }
    if (table.columns.length > MAX_WIDTH) throw new DrillFailure('format_unsupported');
    families.push({ name: table.name, width: table.columns.length, kv: false, rows: table.rows, parts: table.parts });
  }
  if (manifest.kv !== undefined) {
    if (!isRecord(manifest.kv)) throw new DrillFailure('manifest_invalid');
    families.push({ name: KV_FAMILY, width: 2, kv: true, rows: manifest.kv.rows, parts: manifest.kv.parts });
  }
  if (families.length > MAX_TABLES) throw new DrillFailure('format_unsupported');
  return families;
}

/** A part: a key inside the backup without empty, `.` or `..` segments, its row and byte counts and its SHA-256. */
function validPart(
  part: unknown,
  backup: string,
): part is Record<string, unknown> & { key: string; rows: number; bytes: number; sha256: string } {
  return (
    isRecord(part) &&
    typeof part.key === 'string' &&
    part.key.startsWith(backup) &&
    part.key.length <= 1024 &&
    !part.key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') &&
    isCount(part.rows) &&
    isCount(part.bytes) &&
    typeof part.sha256 === 'string' &&
    SHA256.test(part.sha256)
  );
}

/** A manifest's plan; one that names nothing is refused, since it would pass every check. */
export function planOf(manifest: unknown, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  const plan = formatPlan(manifest, backup);
  if (plan.tables.length === 0 && plan.parts.length === 0) throw new DrillFailure('manifest_invalid');
  return plan;
}

/** A native snapshot's or kv-backup-v1's check-only files, or the shared shape's tables and files. */
function formatPlan(manifest: unknown, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  if (isRecord(manifest) && manifest.format === SNAPSHOT_FORMAT) return snapshotPlan(manifest, backup);
  if (isRecord(manifest) && manifest.format === KV_MANIFEST_FORMAT) return kvPlan(manifest, backup);
  const plan = tablesPlan(manifest, backup);
  return { tables: plan.tables, parts: [...plan.parts, ...evidencePlan(manifest, MAX_PARTS - plan.parts.length)] };
}

/**
 * The tables a manifest names, in its order, with their parts: a `tables` list at the top, or under the one key whose
 * value holds it (Tasks' `tasks`, the links app's `links`), and a `kv` family.
 */
function tablesPlan(manifest: unknown, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  const families = familiesOf(manifest);
  const tables: PlanTable[] = [];
  const parts: PlanPart[] = [];
  let total = 0;
  for (const [index, family] of families.entries()) {
    if (!Array.isArray(family.parts) || (family.rows !== undefined && !isCount(family.rows)))
      throw new DrillFailure('manifest_invalid');
    let rows = 0;
    for (const part of family.parts as unknown[]) {
      if (!validPart(part, backup)) throw new DrillFailure('manifest_invalid');
      if (part.bytes > MAX_PART_BYTES || parts.length >= MAX_PARTS) throw new DrillFailure('too_large');
      parts.push({ table: index, key: part.key, rows: part.rows, bytes: part.bytes, sha256: part.sha256 });
      rows += part.rows;
    }
    if (family.rows !== undefined && family.rows !== rows) throw new DrillFailure('manifest_invalid');
    total += rows;
    if (total > MAX_ROWS) throw new DrillFailure('too_large');
    tables.push(
      family.kv
        ? { name: family.name, width: family.width, rows, kv: true }
        : { name: family.name, width: family.width, rows },
    );
  }
  return { tables, parts };
}

/** The first `room` files a manifest shares with other backups (drill-evidence.ts), as CHECK_ONLY parts. */
function evidencePlan(manifest: unknown, room: number): PlanPart[] {
  const files = isRecord(manifest) ? evidenceFiles(manifest) : null;
  if (files === null) throw new DrillFailure('manifest_invalid');
  if (files.some((file) => file.bytes > MAX_PART_BYTES)) throw new DrillFailure('too_large');
  return files.slice(0, room).map((file) => ({ table: CHECK_ONLY, rows: 0, ...file }));
}

/** A native snapshot's plan (drill-snapshot.ts): no tables, and every file it names a CHECK_ONLY part. */
function snapshotPlan(manifest: Record<string, unknown>, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  const files = snapshotFiles(manifest, backup);
  if (files === null) throw new DrillFailure('manifest_invalid');
  if (files.length > MAX_PARTS || files.some((file) => file.bytes > MAX_PART_BYTES))
    throw new DrillFailure('too_large');
  return { tables: [], parts: files.map((file) => ({ table: CHECK_ONLY, rows: 0, ...file })) };
}

/** A KV store base backup's plan (kv-backup.ts): no tables, and every content-addressed object a CHECK_ONLY part. */
function kvPlan(manifest: Record<string, unknown>, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  const parsed = parseKvManifest(manifest);
  if (parsed === null || parsed.kind !== 'base' || !KV_BASE_MANIFEST.test(backup))
    throw new DrillFailure('manifest_invalid');
  if (parsed.objects.length > MAX_PARTS || parsed.objects.some((item) => item.bytes > MAX_PART_BYTES))
    throw new DrillFailure('too_large');
  return { tables: [], parts: parsed.objects.map((item) => ({ table: CHECK_ONLY, rows: 0, ...item })) };
}

/** A manifest's bytes, parsed and planned (planOf); DrillFailure `manifest_invalid` when they are no JSON. */
export function manifestOf(bytes: Uint8Array, backup: string): { tables: PlanTable[]; parts: PlanPart[] } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new DrillFailure('manifest_invalid');
  }
  return planOf(manifest, backup);
}

/** Thrown into a part's stream when the provider failed mid-read: a retry, not a finding. */
class SourceFailure extends Error {}

/**
 * A part's body, counted and hashed as it passes (crypto.DigestStream): the manifest's size is a ceiling, so a longer
 * body stops at the first extra byte. `checked()` answers once the body ended: its size and SHA-256 matched.
 */
export function measured(body: ReadableStream<Uint8Array>, part: Pick<PlanPart, 'bytes' | 'sha256'>) {
  const reader = body.getReader();
  const hasher = new crypto.DigestStream('SHA-256');
  const writer = hasher.getWriter();
  let size = 0;
  let done = false;
  let failure: Error | null = null;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          failure = new SourceFailure();
          controller.error(failure);
          return;
        }
        if (chunk.done) {
          done = true;
          await writer.close();
          controller.close();
          return;
        }
        size += chunk.value.byteLength;
        if (size > part.bytes) {
          failure = new DrillFailure('size_mismatch');
          controller.error(failure);
          await reader.cancel().catch(() => undefined);
          return;
        }
        await writer.write(chunk.value);
        controller.enqueue(chunk.value);
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    /** Whether the source stream reached EOF or failed on its own (false if the sink rejected early). */
    ended: (): boolean => done || failure !== null,
    /** The failure the body itself raised (the provider, or too many bytes), if any. */
    failure: (): Error | null => failure,
    async checked(): Promise<void> {
      if (size !== part.bytes) throw new DrillFailure('size_mismatch');
      if (hexOf(await hasher.digest) !== part.sha256) throw new DrillFailure('sha256_mismatch');
    },
  };
}

/** A part's lines, gunzipped as a stream; at most MAX_TEXT of text. A body failure wins over the gunzip's. */
export async function* partLines(
  body: ReadableStream<Uint8Array>,
  failure: () => Error | null = () => null,
): AsyncGenerator<string> {
  const reader = body
    .pipeThrough(new DecompressionStream('gzip'))
    .pipeThrough(new TextDecoderStream('utf-8', { fatal: true, ignoreBOM: false }))
    .getReader();
  let rest = '';
  let total = 0;
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw failure() ?? new DrillFailure('gzip_invalid');
      }
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > MAX_TEXT) throw new DrillFailure('too_large');
      const lines = (rest + chunk.value).split('\n');
      rest = lines.pop() ?? '';
      yield* lines;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (rest !== '') yield rest;
}

function decodeValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (isRecord(value) && Object.keys(value).length === 1) {
    const encoded = value.blob ?? value.base64;
    if (typeof encoded === 'string') {
      try {
        return Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)).buffer;
      } catch {
        throw new DrillFailure('row_invalid');
      }
    }
    if (value.real === 'Infinity' || value.real === '-Infinity' || value.real === 'NaN') return Number(value.real);
  }
  throw new DrillFailure('row_invalid');
}

/** One line as the scratch's row: `table.width` decoded values (the KV family: the key and the value's JSON text). */
export function rowOf(line: string, table: PlanTable): unknown[] {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    throw new DrillFailure('row_invalid');
  }
  if (!Array.isArray(row) || row.length !== table.width) throw new DrillFailure('row_invalid');
  if (table.kv === true) {
    if (typeof row[0] !== 'string') throw new DrillFailure('row_invalid');
    return [row[0], JSON.stringify(row[1] ?? null)];
  }
  return row.map(decodeValue);
}

/** Streams one part into the scratch, in batches; then its line count, size and SHA-256 must be the manifest's. */
async function loadPart(
  body: ReadableStream<Uint8Array>,
  part: PlanPart,
  table: PlanTable,
  scratch: Scratch,
): Promise<void> {
  const source = measured(body, part);
  let batch: unknown[][] = [];
  let text = 0;
  let rows = 0;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    try {
      await scratch.drillLoad(part.table, table.width, batch);
    } catch {
      throw new DrillFailure('scratch_error');
    }
    batch = [];
    text = 0;
  };
  for await (const line of partLines(source.stream, source.failure)) {
    rows += 1;
    if (rows > part.rows) throw new DrillFailure('rows_mismatch');
    batch.push(rowOf(line, table));
    text += line.length;
    if (batch.length >= LOAD_ROWS || text >= LOAD_TEXT) await flush();
  }
  await source.checked();
  if (rows !== part.rows) throw new DrillFailure('rows_mismatch');
  await flush();
}

/** Reads one CHECK_ONLY part to its end: its size and SHA-256 must be the manifest's. */
async function checkPart(body: ReadableStream<Uint8Array>, part: PlanPart): Promise<void> {
  const source = measured(body, part);
  const reader = source.stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  await source.checked();
}

/** The reason and backup a drill leaves: one that could not run takes back nothing an earlier one found. */
function finding(previous: DrillResult | undefined, reason: DrillReason | null, backup: string | null) {
  const ran = reason === null || !INCONCLUSIVE.has(reason);
  if (ran || !previous?.reason || INCONCLUSIVE.has(previous.reason)) return { reason, backup };
  return { reason: previous.reason, backup: previous.backup };
}

function finished(
  state: DrillState,
  job: DrillJob,
  now: number,
  reason: DrillReason | null,
  build: string | null,
): void {
  const previous = state.apps[job.app];
  const backup = job.backup === '' ? null : job.backup;
  const okBackup = reason === null ? backup : (previous?.ok_backup ?? (previous?.ok === true ? previous.backup : null));
  state.apps[job.app] = {
    at: now,
    ok: reason === null,
    ...finding(previous, reason, backup),
    first_at: previous?.first_at ?? previous?.at ?? now,
    ok_at: reason === null ? now : (previous?.ok_at ?? null),
    ok_backup: okBackup,
    tables: job.tables.length,
    rows: job.tables.reduce((sum, table) => sum + table.rows, 0),
    parts: job.next,
    bytes: job.bytes,
    duration_ms: Math.max(now - job.started_at, 0),
    build,
  };
  state.job = null;
  console.log(
    JSON.stringify({
      event: 'restore_drill',
      app: job.app,
      ok: reason === null,
      reason,
      tables: job.tables.length,
      parts: job.next,
      bytes: job.bytes,
    }),
  );
}

export interface DrillDeps {
  readonly kv: Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
  readonly apps: readonly string[];
  readonly source: (app: string) => DrillSource;
  readonly scratch: Scratch;
  /** The running deployment (BUILD_SHA); absent or null when unknown. */
  readonly build?: string | null;
}

/**
 * One drill step at `now`: start the due app's drill (find its newest backup and plan it), load the next parts, or
 * check and finish. The caller arms the Alarm for drillDue().
 */
export async function drillStep(deps: DrillDeps, now: number): Promise<void> {
  const state = drillState(deps.kv) ?? { since: now, job: null, apps: {} };
  try {
    if (state.job === null) {
      const app = dueApp(state, deps.apps, now, deps.build ?? null);
      if (app !== null) await start(state, app, deps, now);
    } else if (state.job.due <= now) {
      await load(state, state.job, deps, now);
    }
  } finally {
    deps.kv.put(DRILL_KEY, state);
  }
}

async function start(state: DrillState, app: string, deps: DrillDeps, now: number): Promise<void> {
  const job: DrillJob = {
    app,
    backup: '',
    manifest_sha256: '',
    started_at: now,
    tables: [],
    parts: 0,
    next: 0,
    errors: 0,
    due: now + CONTINUE_MS,
    bytes: 0,
  };
  let newest;
  try {
    newest = await deps.source(app).newest();
  } catch (error) {
    // Nothing is planned yet: a provider failure is retried as a failed drill is, a day later.
    finished(state, job, now, reasonOf(error, 'provider_error'), deps.build ?? null);
    return;
  }
  if (newest === null) {
    finished(state, job, now, 'no_backup', deps.build ?? null);
    return;
  }
  let planned: DrillJob = { ...job, backup: newest.backup };
  try {
    if (newest.manifest.byteLength > MAX_MANIFEST_BYTES) throw new DrillFailure('too_large');
    const plan = manifestOf(newest.manifest, newest.backup);
    planned = {
      ...planned,
      manifest_sha256: hexOf(await crypto.subtle.digest('SHA-256', newest.manifest)),
      tables: plan.tables,
      parts: plan.parts.length,
    };
  } catch (error) {
    finished(state, planned, now, reasonOf(error, 'manifest_invalid'), deps.build ?? null);
    return;
  }
  try {
    await deps.scratch.drillReset();
  } catch {
    finished(state, planned, now, 'scratch_error', deps.build ?? null);
    return;
  }
  state.job = planned;
}

/** A provider failure in a step: tried again ERROR_RETRY_MS later from the same part, MAX_ERRORS times in a row. */
function retry(job: DrillJob, now: number): void {
  job.errors += 1;
  if (job.errors >= MAX_ERRORS) throw new DrillFailure('provider_error');
  job.due = now + ERROR_RETRY_MS;
}

/** The planned manifest's parts, read again: null after a provider failure. */
async function plannedParts(source: DrillSource, job: DrillJob): Promise<PlanPart[] | null> {
  let body: ReadableStream<Uint8Array> | null;
  let bytes: Uint8Array;
  try {
    const key = job.backup.endsWith('.json') ? job.backup : job.backup + MANIFEST;
    body = await source.open(key);
    if (body === null) throw new DrillFailure('part_missing');
    bytes = await readBounded(body, MAX_MANIFEST_BYTES);
  } catch (error) {
    if (error instanceof DrillFailure) throw error;
    return null;
  }
  if (hexOf(await crypto.subtle.digest('SHA-256', bytes)) !== job.manifest_sha256) {
    throw new DrillFailure('manifest_changed');
  }
  return manifestOf(bytes, job.backup).parts;
}

async function load(state: DrillState, job: DrillJob, deps: DrillDeps, now: number): Promise<void> {
  const source = deps.source(job.app);
  try {
    const parts = await plannedParts(source, job);
    if (parts === null) {
      retry(job, now);
      return;
    }
    // `next` is stored when a step ends: one cut off with the object (a release) left rows of the parts it repeats.
    const repeated = parts.slice(job.next, job.next + STEP_PARTS).map((part) => part.table);
    for (const table of new Set(repeated))
      if (table !== CHECK_ONLY) await trim(deps.scratch, parts.slice(0, job.next), table);
    let bytes = 0;
    for (let taken = 0; taken < STEP_PARTS; taken += 1) {
      const part = parts[job.next];
      if (part === undefined || (taken > 0 && bytes + part.bytes > STEP_BYTES)) break;
      const table = part.table === CHECK_ONLY ? null : job.tables[part.table];
      if (table === undefined) throw new DrillFailure('manifest_changed');
      let body: ReadableStream<Uint8Array> | null;
      try {
        body = await source.open(part.key);
      } catch {
        retry(job, now);
        return;
      }
      if (body === null) throw new DrillFailure('part_missing');
      try {
        await (table === null ? checkPart(body, part) : loadPart(body, part, table, deps.scratch));
      } catch (error) {
        if (!(error instanceof SourceFailure)) throw error;
        // The provider failed mid-part: drop the part's rows already in (a fresh table's rowids are 1..n), then retry.
        if (table !== null) await trim(deps.scratch, parts.slice(0, job.next), part.table);
        retry(job, now);
        return;
      }
      job.next += 1;
      job.errors = 0;
      job.bytes += part.bytes;
      bytes += part.bytes;
    }
    if (job.next < parts.length) {
      job.due = now + CONTINUE_MS;
      return;
    }
    await verify(job, deps.scratch);
    await wipe(deps.scratch);
    finished(state, job, now, null, deps.build ?? null);
  } catch (error) {
    await wipe(deps.scratch);
    finished(state, job, now, reasonOf(error, 'scratch_error'), deps.build ?? null);
  }
}

/** Every part is in: each table must hold exactly the manifest's rows, and the database must be sound. */
async function verify(job: DrillJob, scratch: Scratch): Promise<void> {
  for (const [index, table] of job.tables.entries()) {
    if (table.rows === 0) continue;
    let count: number;
    try {
      count = await scratch.drillLoad(index, table.width, []);
    } catch {
      throw new DrillFailure('scratch_error');
    }
    if (count !== table.rows) throw new DrillFailure('count_mismatch');
  }
  let check: string;
  try {
    check = await scratch.drillCheck();
  } catch {
    throw new DrillFailure('scratch_error');
  }
  if (check === 'failed') throw new DrillFailure('integrity_failed');
}

/** Keeps only the rows the parts `before` loaded into `table`. */
async function trim(scratch: Scratch, before: readonly PlanPart[], table: number): Promise<void> {
  const rows = before.reduce((sum, earlier) => sum + (earlier.table === table ? earlier.rows : 0), 0);
  try {
    await scratch.drillTrim(table, rows);
  } catch {
    throw new DrillFailure('scratch_error');
  }
}

async function wipe(scratch: Scratch): Promise<void> {
  try {
    await scratch.drillWipe();
  } catch {
    // The next drill resets the scratch first.
  }
}

/** Storage's own drill as drillOps reads it: @ziyixi/backup-kit's DrillRecord (restore.ts), whose last code '' passed. */
export interface OwnDrill {
  readonly since: number;
  readonly last: { readonly code: string } | null;
  readonly last_passed_at: number | null;
}

/** ops-v1 allows a signal 12 metrics: the drills' warnings name their apps and reasons within them. */
const SIGNAL_METRICS_MAX = 12;
const METRIC_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/** An app a warning is about, and why when there is a reason to name. */
interface Named {
  readonly app: string;
  readonly reason: string | null;
}

/**
 * A warning's metrics: `apps` (how many it is about), then `app_<app>` (1) for each and `reason_<reason>` (how many for
 * it), hyphens as underscores, while ops-v1's 12 metrics last, so the item says which drill it is and why without a look
 * at the logs. `apps` still counts them all.
 */
function namedMetrics(named: readonly Named[]): Record<string, number> {
  const metrics: Record<string, number> = { apps: named.length };
  const add = (name: string): void => {
    if (!METRIC_NAME.test(name)) return;
    if (Object.hasOwn(metrics, name)) metrics[name] = (metrics[name] ?? 0) + 1;
    else if (Object.keys(metrics).length < SIGNAL_METRICS_MAX) metrics[name] = 1;
  };
  for (const { app } of named) add(`app_${app.replace(/-/g, '_')}`);
  for (const { reason } of named) if (reason !== null) add(`reason_${reason.replace(/-/g, '_')}`);
  return metrics;
}

/** Whether an app has had no backup to drill yet: a new app before its first one, or before that one's copy is here. */
const awaitsFirstBackup = (result: DrillResult | undefined): boolean =>
  result?.reason === 'no_backup' && result.ok_at === null;

/** What one app's drills say: its last pass, since when one is due, why the newest failed, and how long it may lack one. */
interface Drilled {
  readonly app: string;
  readonly okAt: number | null;
  readonly since: number;
  readonly failed: string | null;
  readonly waiting: boolean;
}

function drilledApp(state: DrillState, app: string): Drilled {
  const result = state.apps[app];
  const reason = result?.reason ?? null;
  const waiting = awaitsFirstBackup(result);
  return {
    app,
    okAt: result?.ok_at ?? null,
    since: result?.first_at ?? result?.at ?? state.since,
    failed: reason !== null && !waiting && !INCONCLUSIVE.has(reason) ? reason : null,
    waiting,
  };
}

/** Storage's own drill (`own`) with the one of its second copy: the one further behind speaks for both, and either fails. */
function ownDrilled(own: OwnDrill, copy: Drilled | undefined): Drilled {
  const restored: Drilled = {
    app: SELF,
    okAt: own.last_passed_at,
    since: own.since,
    failed: own.last !== null && own.last.code !== '' ? own.last.code : null,
    waiting: false,
  };
  if (copy === undefined) return restored;
  const behind = restored.okAt === null || (copy.okAt !== null && restored.okAt <= copy.okAt) ? restored : copy;
  return { ...behind, failed: restored.failed ?? copy.failed };
}

/**
 * The Ops status's part (ops-status.ts): `drill_<app>_age_hours` since each app's last passed drill (absent before
 * one), and two warnings, which name their apps and reasons (namedMetrics): restore_drill_failed (the newest drill that
 * ran found its backup wrong) and restore_drill_stale (an app without a passed drill for DRILL_STALE_MS, or a new one
 * still without a backup after FIRST_BACKUP_MS: before that its drill only waits, and nothing is reported). Storage's
 * own drill (`own`, null before its first; absent while it does not run) and the off-site copy share the app SELF.
 */
export function drillOps(state: DrillState | null, apps: readonly string[], now: number, own?: OwnDrill | null) {
  const counters: Record<string, number> = {};
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  const copies: Drilled[] = state === null ? [] : apps.map((app) => drilledApp(state, app));
  const results = own
    ? [
        ...copies.filter((copy) => copy.app !== SELF),
        ownDrilled(
          own,
          copies.find((copy) => copy.app === SELF),
        ),
      ]
    : copies;
  if (results.length === 0) return { counters, signals };
  const failed: Named[] = [];
  const stale: Named[] = [];
  let emitted = 0;
  for (const { app, okAt, since, failed: reason, waiting } of results) {
    if (okAt !== null && !SELF_DRILLED.has(app) && emitted < MAX_APP_COUNTERS) {
      counters[`drill_${app.replace(/-/g, '_')}_age_hours`] = Math.max(Math.floor((now - okAt) / 3_600_000), 0);
      emitted += 1;
    }
    if (reason !== null) failed.push({ app, reason });
    if (now - (okAt ?? since) > (waiting ? FIRST_BACKUP_MS : DRILL_STALE_MS))
      stale.push({ app, reason: waiting ? 'no_backup' : null });
  }
  if (failed.length > 0) signals.push({ code: 'restore_drill_failed', metrics: namedMetrics(failed) });
  if (stale.length > 0) signals.push({ code: 'restore_drill_stale', metrics: namedMetrics(stale) });
  return { counters, signals };
}

/** The prefix of a backup named by `latest.json` or a folder, checked. */
export function backupPrefix(value: unknown): string | null {
  return typeof value === 'string' && PREFIX.test(value) ? value : null;
}

/** A small JSON body (a manifest) read whole, at most `maxBytes`: one more byte is `too_large`. */
export async function readBounded(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const bytes = await readCapped(body, maxBytes);
  if (bytes === null) throw new DrillFailure('too_large');
  return bytes;
}

const emptyBody = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.close();
    },
  });

const notFound = (error: unknown) => error instanceof RpcError && error.code === Code.NOT_FOUND;

/**
 * An app's second copy in Dropbox (`<app>-copies`): the newest `backups/<job start>/` folder whose manifest is there
 * (a copy writes its manifest last, so a folder without one is incomplete); without one, the newest complete native
 * snapshot (drill-snapshot.ts, Mail Hero's layout).
 */
export function dropboxSource(dropbox: Pick<Dropbox, 'json' | 'download'>, namespace: string): DrillSource {
  const open = async (key: string): Promise<ReadableStream<Uint8Array> | null> => {
    let download;
    try {
      download = await dropbox.download(providerPath(namespace, key), null);
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    if (!download.response.ok) {
      await download.response.body?.cancel();
      throw new Error('PROVIDER_RESPONSE_INVALID');
    }
    return inTime(download) ?? emptyBody();
  };
  const read = async (key: string): Promise<Uint8Array | null> => {
    const body = await open(key);
    return body === null ? null : readBounded(body, MAX_MANIFEST_BYTES);
  };
  const newestBackup = async (): Promise<{ backup: string; manifest: Uint8Array } | null> => {
    const names = (await folderNames(dropbox, providerRoot(namespace) + '/backups')) ?? [];
    const folders = names.map((name) => backupPrefix('backups/' + name + '/')).filter((name) => name !== null);
    for (const backup of folders.sort().reverse().slice(0, NEWEST_TRIES)) {
      const manifest = await read(backup + MANIFEST);
      if (manifest !== null) return { backup, manifest };
    }
    return null;
  };
  const newestKvBase = async (): Promise<{ backup: string; manifest: Uint8Array } | null> => {
    const names = (await fileNames(dropbox, providerRoot(namespace) + '/manifests')) ?? [];
    const bases = names.map((name) => 'manifests/' + name).filter((key) => KV_BASE_MANIFEST.test(key));
    for (const backup of bases.sort().reverse().slice(0, NEWEST_TRIES)) {
      const manifest = await read(backup);
      if (manifest !== null) return { backup, manifest };
    }
    return null;
  };
  return {
    async newest() {
      return (await newestBackup()) ?? (await newestSnapshot(dropbox, namespace, read)) ?? (await newestKvBase());
    },
    open,
  };
}
