/**
 * Restoring a daily backup (backup.ts) into an empty store (../../docs/backup.md "Restore"). The owner starts it with
 * BackupService's RestoreBackup (common.backup.v1, api.ts), behind the Worker's Access, Origin and CSRF checks;
 * MailsortState reads the named backup (or the newest, latest.json) from its own BACKUPS bucket and loads it in bounded
 * Alarm steps a second apart (state.ts tick):
 *
 * 1. schema: every table of the store is dropped and the backup's tables and indexes are created from its manifest,
 *    in one transaction. The store held none of the owner's records when the restore started (backup.ts storeEmpty;
 *    the operation runs Home's backup_now had refused there are none), or only what a failed restore loaded;
 * 2. rows: at most RESTORE_STEP_PARTS parts (RESTORE_STEP_BYTES) per step, each read from R2 and checked against the
 *    manifest's SHA-256 and row count before it is inserted; the inserts and the cursor's move are one transaction,
 *    so a failed step repeats nothing. At most RESTORE_ROWS_PER_DAY SQLite rows are written per UTC day: the
 *    account's free allowance is shared by every Durable Object;
 * 3. finish: every table's rows are counted against the manifest (the verification GetBackupStatus shows), the
 *    store is migrated from the backup's schema version, and the restored state is made safe for the pipeline: ledger
 *    intents in flight become history (writes.ts abandonInFlight) and nothing is sent to Gmail again, an unfinished
 *    unread batch ends, and the Gmail history cursor is dropped, so intake resumes from the mailbox's current state
 *    and label changes made since the backup are never read as the owner's feedback. The daily backup then runs at once.
 *
 * Until it succeeds every other mutation is refused (RESTORE_RUNNING), Ops answers no operation run (`unavailable`:
 * `op_runs` is a table it drops, loads and counts), and neither the pipeline nor the backup runs.
 * BACKUP_MAX_ERRORS failed steps in a row fail it; RestoreBackup starts a failed one again from step 1. Its state
 * lives in the object's key-value storage (`restore`), which no step drops. Table names, counts and codes are logged.
 *
 * A drill (startDrill: the monthly restore drill of @ziyixi/backup-kit drill.ts) is the same restore of the newest
 * complete backup into a scratch object of the class: the same checks, the migration and the restored state's safety
 * on real rows, but no daily row allowance (the account is on Workers Paid, and a drill that waited for the next UTC
 * day would only reach its deadline). Its end, passed or failed, drops every table and keeps only its state, which
 * stays unfinished for good: the scratch never runs the pipeline or a backup, and the next drill starts over it.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import {
  DRILL_OBJECT,
  drillDue,
  drillRecord,
  drillTick,
  tableCount,
  wireTime,
  type DrillRecord,
  type DrillState,
  type RestoreRefusal,
  type RestoreView,
} from '@ziyixi/backup-kit';
import {
  BACKUP_FORMAT,
  BACKUP_PREFIX,
  backupLatest,
  LATEST,
  MANIFEST,
  resetBackup,
  sqlName,
  storeEmpty,
  storeTables,
  type BackupManifest,
  type Kv,
} from './backup.ts';
import {
  BACKUP_CONTINUE_MS,
  BACKUP_MAX_ERRORS,
  BACKUP_STEP_RETRY_MS,
  DAY,
  RESTORE_ROWS_PER_DAY,
  RESTORE_STEP_BYTES,
  RESTORE_STEP_PARTS,
} from './limits.ts';
import { REASONS, sortError } from './reasons.ts';
import { SCHEMA_VERSION, senderHashesToBackfill, utcDay, type Store, type Value } from './store.ts';
import { endUnread } from './unread.ts';
import { abandonInFlight } from './writes.ts';

const STATE_KEY = 'restore';

/**
 * The monthly restore drill (../../docs/backup.md "Restore drill"; @ziyixi/backup-kit drill.ts): the scratch object's
 * name, the store's record of its drills in the KV, and its call to the scratch.
 */
export { DRILL_OBJECT, drillRecord, drillTick, type DrillRecord };

/** When the store's next call to its drill's scratch is due: never without the bucket or before its first complete backup. */
export function storeDrillDue(bucket: R2Bucket | undefined, kv: Kv, now: number): number {
  if (bucket === undefined || backupLatest(kv) === null) return Infinity;
  return drillDue(drillRecord(kv), now);
}
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface RestoreState {
  state: 'running' | 'succeeded' | 'failed';
  /** A drill into a scratch object (startDrill): emptied at its end, never finished for the app. */
  drill?: true;
  backup: string;
  schema_version: number;
  started_at: number;
  ended_at: number | null;
  /** `migrate` once `finish` verified the counts. */
  step: 'schema' | 'rows' | 'finish' | 'migrate';
  /** The manifest's table and part that load next. */
  table: number;
  part: number;
  errors: number;
  error_code: string;
  /** When the next step may run (ms). */
  next_step: number;
  /** The UTC day of `day_rows`, the SQLite rows the restore wrote on it. */
  day: string;
  day_rows: number;
  tables: { name: string; backup_rows: number; restored_rows: number }[];
}

export interface RestoreDeps {
  readonly store: Store;
  readonly kv: Kv;
  readonly bucket: R2Bucket | undefined;
  readonly transact: <T>(fn: () => T) => T;
}

/** A failure of the backup's own content, with its safe code. */
class RestoreFailure extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ restore: fields }));
}

export function restoreState(kv: Kv): RestoreState | null {
  return kv.get<RestoreState>(STATE_KEY) ?? null;
}

/** A restore runs or failed, or a drill ran here: every other mutation waits, and so do the pipeline and the backup. */
export function restoreUnfinished(kv: Kv): boolean {
  const state = restoreState(kv);
  return state !== null && (state.state !== 'succeeded' || state.drill === true);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The manifest of `prefix`, every name, statement and part checked against the format before anything is loaded. */
async function readManifest(bucket: R2Bucket, prefix: string): Promise<BackupManifest> {
  const object = await bucket.get(prefix + MANIFEST);
  if (object === null) throw new RestoreFailure('manifest_missing');
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await object.text()) as BackupManifest;
  } catch {
    throw new RestoreFailure('manifest_invalid');
  }
  const names = new Set<string>();
  const valid =
    manifest.format === BACKUP_FORMAT &&
    count(manifest.schema_version) &&
    manifest.schema_version > 0 &&
    Array.isArray(manifest.tables) &&
    manifest.tables.every((table) => {
      if (
        !IDENTIFIER.test(table.name) ||
        table.name.startsWith('sqlite_') ||
        table.name.startsWith('_cf_') ||
        names.has(table.name)
      )
        return false;
      names.add(table.name);
      const statement = (sql: unknown, pattern: RegExp) =>
        typeof sql === 'string' && pattern.test(sql) && !sql.includes(';');
      return (
        statement(table.sql, new RegExp(`^CREATE TABLE "?${table.name}"?\\s*\\(`)) &&
        Array.isArray(table.indexes) &&
        table.indexes.every((sql) =>
          statement(sql, new RegExp(`^CREATE (UNIQUE )?INDEX [^;]* ON "?${table.name}"?\\s*\\(`)),
        ) &&
        Array.isArray(table.columns) &&
        table.columns.length > 0 &&
        table.columns.every((column) => IDENTIFIER.test(column)) &&
        count(table.rows) &&
        Array.isArray(table.parts) &&
        table.parts.every(
          (part) =>
            part.key.startsWith(`${prefix}${table.name}/`) &&
            !part.key.includes('..') &&
            SHA256.test(part.sha256) &&
            count(part.rows) &&
            count(part.bytes),
        ) &&
        table.parts.reduce((sum, part) => sum + part.rows, 0) === table.rows
      );
    }) &&
    names.has('meta');
  if (!valid) throw new RestoreFailure('manifest_invalid');
  return manifest;
}

/**
 * Whether a restore may start now: into a store with none of the owner's records, or after a failed restore. The restore
 * that runs when the same backup, or none, is named again (its progress); another backup is RESTORE_RUNNING.
 */
function refuseUnlessReady(deps: RestoreDeps, prefix: string | null): RestoreState | null {
  const current = restoreState(deps.kv);
  if (current?.state === 'running') {
    if (prefix === null || prefix === current.backup) return current;
    throw sortError('RESTORE_RUNNING');
  }
  if (current?.state === 'succeeded' || (current === null && !storeEmpty(deps.store)))
    throw sortError('STORE_NOT_EMPTY');
  return null;
}

/** The newest complete backup's prefix (latest.json), or null when there is none or it is not one. */
async function latestPrefix(bucket: R2Bucket): Promise<string | null> {
  const latest = await bucket.get(LATEST);
  const prefix: unknown =
    latest === null
      ? null
      : await latest.json<{ key?: unknown }>().then(
          (value) => value.key,
          () => null,
        );
  return typeof prefix === 'string' && BACKUP_PREFIX.test(prefix) ? prefix : null;
}

/**
 * RestoreBackup: checks the target and the backup's manifest, then records the restore; the Alarm loads it. An empty
 * `backup` is the newest complete one. A repeat while it runs answers the restore as it is.
 */
export async function startRestore(deps: RestoreDeps, backup: string, now: number): Promise<RestoreState> {
  const named = backup.trim();
  const requested = named === '' ? null : named.endsWith('/') ? named : `${named}/`;
  if (requested !== null && !BACKUP_PREFIX.test(requested))
    throw new RpcError(
      REASONS.BAD_REQUEST.code,
      'BAD_REQUEST',
      'backup must be a prefix like backups/2026-10-28T114100Z/',
    );
  const bucket = deps.bucket;
  if (bucket === undefined) throw sortError('BACKUP_NOT_FOUND');
  const running = refuseUnlessReady(deps, requested);
  if (running !== null) return running;
  const prefix = requested ?? (await latestPrefix(bucket));
  if (prefix === null) throw sortError('BACKUP_NOT_FOUND');
  let manifest: BackupManifest;
  try {
    manifest = await readManifest(bucket, prefix);
  } catch (error) {
    if (error instanceof RestoreFailure)
      throw sortError(error.code === 'manifest_missing' ? 'BACKUP_NOT_FOUND' : 'BACKUP_UNSUPPORTED');
    throw sortError('DEPENDENCY_UNAVAILABLE');
  }
  // A backup made by a newer release has a schema this one cannot migrate from.
  if (manifest.schema_version > SCHEMA_VERSION) throw sortError('BACKUP_UNSUPPORTED');
  return deps.transact(() => {
    const raced = refuseUnlessReady(deps, prefix);
    if (raced !== null) return raced;
    const state: RestoreState = {
      state: 'running',
      backup: prefix,
      schema_version: manifest.schema_version,
      started_at: now,
      ended_at: null,
      step: 'schema',
      table: 0,
      part: 0,
      errors: 0,
      error_code: '',
      next_step: now,
      day: utcDay(now),
      day_rows: 0,
      tables: manifest.tables.map((table) => ({ name: table.name, backup_rows: table.rows, restored_rows: 0 })),
    };
    deps.kv.put(STATE_KEY, state);
    log({ started: prefix, tables: manifest.tables.length });
    return state;
  });
}

/**
 * In the drill's scratch: starts a drill of the newest complete backup (latest.json), or resumes the one running; null,
 * or why it did not start. A drill that ended starts over (its end emptied the scratch); an owner's restore is never
 * drilled over. R2's own failures throw: the caller tries again later.
 */
export async function startDrill(deps: RestoreDeps, now: number): Promise<RestoreRefusal | null> {
  const current = restoreState(deps.kv);
  if (current !== null && current.drill !== true) return 'restore_running';
  if (current?.state === 'running') return null;
  if (current === null && !storeEmpty(deps.store)) return 'store_not_empty';
  const bucket = deps.bucket;
  if (bucket === undefined) return 'backup_not_found';
  const prefix = await latestPrefix(bucket);
  if (prefix === null) return 'backup_not_found';
  let manifest: BackupManifest;
  try {
    manifest = await readManifest(bucket, prefix);
  } catch (error) {
    if (!(error instanceof RestoreFailure)) throw error;
    return error.code === 'manifest_missing' ? 'backup_not_found' : 'backup_unreadable';
  }
  if (manifest.schema_version > SCHEMA_VERSION) return 'backup_unsupported';
  return deps.transact(() => {
    // Again after the reads, with nothing awaited until the state is stored.
    const raced = restoreState(deps.kv);
    if (raced !== null && raced.drill !== true) return 'restore_running';
    if (raced?.state === 'running') return null;
    const state: RestoreState = {
      state: 'running',
      drill: true,
      backup: prefix,
      schema_version: manifest.schema_version,
      started_at: now,
      ended_at: null,
      step: 'schema',
      table: 0,
      part: 0,
      errors: 0,
      error_code: '',
      next_step: now,
      day: utcDay(now),
      day_rows: 0,
      tables: manifest.tables.map((table) => ({ name: table.name, backup_rows: table.rows, restored_rows: 0 })),
    };
    deps.kv.put(STATE_KEY, state);
    log({ started: prefix, tables: manifest.tables.length, drill: true });
    return null;
  });
}

/** A drill's end: every table dropped, only its state kept. A failure here leaves the next drill's first step to drop them. */
function wipe(deps: RestoreDeps): void {
  try {
    deps.transact(() => {
      for (const table of storeTables(deps.store)) deps.store.run(`DROP TABLE ${sqlName(table.name)}`);
    });
  } catch {
    log({ error: 'wipe_failed', drill: true });
  }
}

/** Runs the restore step due at `now`; answers when the next one is due (Infinity once it ended). */
export async function runRestore(deps: RestoreDeps, now: number): Promise<number> {
  const state = restoreState(deps.kv);
  if (state?.state !== 'running') return Infinity;
  if (state.next_step > now) return state.next_step;
  if (state.day !== utcDay(now)) {
    state.day = utcDay(now);
    state.day_rows = 0;
  }
  const step = state.step;
  try {
    if (deps.bucket === undefined) throw new RestoreFailure('no_bucket');
    const manifest = await readManifest(deps.bucket, state.backup);
    state.next_step = now + BACKUP_CONTINUE_MS;
    if (step === 'schema') schemaStep(deps, state, manifest);
    else if (step === 'rows') await rowsStep(deps, deps.bucket, state, manifest, now);
    else await finishStep(deps, state, manifest, now);
    state.errors = 0;
  } catch (error) {
    // R2 or SQLite failed, or the backup itself is broken: the step runs again from what is loaded.
    state.errors += 1;
    state.next_step = now + BACKUP_STEP_RETRY_MS;
    const code = error instanceof RestoreFailure ? error.code : 'storage_error';
    log({ error: code, step, errors: state.errors });
    if (state.errors >= BACKUP_MAX_ERRORS) {
      state.state = 'failed';
      state.error_code = code;
      state.ended_at = now;
      log({ failed: code, backup: state.backup, ...(state.drill === true ? { drill: true } : {}) });
      if (state.drill === true) wipe(deps);
    }
  }
  deps.kv.put(STATE_KEY, state);
  return state.state === 'running' ? state.next_step : Infinity;
}

/** Every table dropped and the backup's created, with its indexes, in one transaction. */
function schemaStep(deps: RestoreDeps, state: RestoreState, manifest: BackupManifest): void {
  const { store } = deps;
  deps.transact(() => {
    for (const table of storeTables(store)) store.run(`DROP TABLE ${sqlName(table.name)}`);
    for (const table of manifest.tables) store.run(table.sql);
    for (const table of manifest.tables) for (const index of table.indexes) store.run(index);
    deps.kv.put(STATE_KEY, { ...state, step: 'rows' } satisfies RestoreState);
  });
  state.step = 'rows';
}

function bytesOf(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** One stored JSON value back as SQLite's (backup.ts encodeValue). */
function decodeValue(value: unknown): Value {
  if (value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
    return value;
  if (typeof value === 'object' && 'blob' in value && typeof value.blob === 'string') return bytesOf(value.blob);
  if (typeof value === 'object' && 'real' in value && (value.real === 'Infinity' || value.real === '-Infinity'))
    return Number(value.real);
  throw new RestoreFailure('part_rows');
}

async function sha256(data: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** Parts, each checked, then inserted with the cursor's move in one transaction, within the step's and the day's budget. */
async function rowsStep(
  deps: RestoreDeps,
  bucket: R2Bucket,
  state: RestoreState,
  manifest: BackupManifest,
  now: number,
): Promise<void> {
  const { store } = deps;
  let parts = 0;
  let bytes = 0;
  while (parts < RESTORE_STEP_PARTS && bytes < RESTORE_STEP_BYTES) {
    if (state.drill !== true && state.day_rows >= RESTORE_ROWS_PER_DAY) {
      state.next_step = Math.floor(now / DAY) * DAY + DAY;
      log({ waiting: 'daily_rows', rows: state.day_rows });
      return;
    }
    const table = manifest.tables[state.table];
    if (table === undefined) {
      state.step = 'finish';
      return;
    }
    const part = table.parts[state.part];
    if (part === undefined) {
      state.table += 1;
      state.part = 0;
      continue;
    }
    const object = await bucket.get(part.key);
    if (object === null) throw new RestoreFailure('part_missing');
    const data = new Uint8Array(await object.arrayBuffer());
    if ((await sha256(data)) !== part.sha256) throw new RestoreFailure('part_checksum');
    let rows: Value[][];
    try {
      const text = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
      rows = text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const row = JSON.parse(line) as unknown;
          if (!Array.isArray(row) || row.length !== table.columns.length) throw new RestoreFailure('part_rows');
          return row.map(decodeValue);
        });
    } catch {
      throw new RestoreFailure('part_rows');
    }
    if (rows.length !== part.rows) throw new RestoreFailure('part_rows');
    const insert = `INSERT INTO ${sqlName(table.name)} (${table.columns.map(sqlName).join(', ')}) VALUES (${table.columns.map(() => '?').join(', ')})`;
    const index = state.table;
    const next = deps.transact(() => {
      let written = 0;
      for (const row of rows) written += store.run(insert, ...row);
      const moved: RestoreState = {
        ...state,
        part: state.part + 1,
        day_rows: state.day_rows + written,
        tables: state.tables.map((entry, at) =>
          at === index ? { ...entry, restored_rows: entry.restored_rows + rows.length } : entry,
        ),
      };
      deps.kv.put(STATE_KEY, moved);
      return moved;
    });
    Object.assign(state, next);
    parts += 1;
    bytes += data.byteLength;
  }
}

/** Counts against the manifest, the migration, the safe pipeline state; then the restore has succeeded. */
async function finishStep(
  deps: RestoreDeps,
  state: RestoreState,
  manifest: BackupManifest,
  now: number,
): Promise<void> {
  const { store } = deps;
  // Counted once: a repeat after the migration below (the step failed, or the object restarted after it) keeps the
  // verified counts, since a migration may add, drop or change rows and tables.
  if (state.step === 'finish') {
    state.tables = manifest.tables.map((table) => ({
      name: table.name,
      backup_rows: table.rows,
      restored_rows: store.count(`SELECT count(*) AS n FROM ${sqlName(table.name)}`),
    }));
    if (state.tables.some((table) => table.restored_rows !== table.backup_rows))
      throw new RestoreFailure('count_mismatch');
    state.step = 'migrate';
    deps.kv.put(STATE_KEY, state);
  }
  store.migrate(deps.transact, await senderHashesToBackfill(store));
  const done: RestoreState = { ...state, state: 'succeeded', ended_at: now };
  const abandoned = deps.transact(() => {
    const rows = abandonInFlight(store, 'restored');
    endUnread(store);
    store.deleteMeta('history_cursor');
    deps.kv.put(STATE_KEY, done);
    resetBackup(deps.kv);
    return rows;
  });
  Object.assign(state, done);
  if (state.drill === true) wipe(deps);
  log({
    succeeded: state.backup,
    tables: state.tables.length,
    rows: state.tables.reduce((sum, table) => sum + table.restored_rows, 0),
    abandoned,
    ...(state.drill === true ? { drill: true } : {}),
  });
}

/**
 * The state as @ziyixi/backup-kit's drill.ts reads a scratch's (drillTick): its end and code, the rows loaded by table,
 * and once it succeeded the verification, every table's rows against the manifest.
 */
export function drillView(state: RestoreState): DrillState {
  return {
    backup: state.backup,
    phase: state.state === 'succeeded' ? 'done' : state.state,
    ...(state.drill === true ? { drill: true as const } : {}),
    loaded: Object.fromEntries(state.tables.map((table) => [table.name, table.restored_rows])),
    error_code: state.error_code,
    verification:
      state.state !== 'succeeded'
        ? null
        : state.tables.map((table) => ({
            name: table.name,
            expected: table.backup_rows,
            restored: table.restored_rows,
            ok: table.restored_rows === table.backup_rows,
          })),
  };
}

/**
 * The restore as common.backup.v1.BackupRestore: every table of the manifest with its rows loaded so far (counted in the
 * store once it succeeded), the backup's schema version, and while it waits for the next UTC day's share of the free
 * SQLite writes, when it goes on.
 */
export function restoreView(state: RestoreState, now: number): RestoreView {
  const waiting = state.state === 'running' && state.next_step > now + BACKUP_STEP_RETRY_MS;
  return {
    backup: state.backup,
    state: state.state,
    start_time: wireTime(state.started_at),
    ...(state.ended_at === null ? {} : { end_time: wireTime(state.ended_at) }),
    ...(state.error_code === '' ? {} : { error_code: state.error_code }),
    ...(state.tables.length === 0
      ? {}
      : {
          tables: state.tables.map((table) =>
            tableCount({ name: table.name, expected: table.backup_rows, restored: table.restored_rows }),
          ),
        }),
    ...(state.schema_version > 0 ? { schema_version: state.schema_version } : {}),
    ...(waiting ? { resume_time: wireTime(state.next_step) } : {}),
  };
}
