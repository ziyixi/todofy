/**
 * The restore of a backup (backup.ts; docs/backup.md) into this HomeState, from its own HOME_BACKUPS bucket, copied
 * from Personal MCP's (personal-mcp/worker/src/restore.ts). The owner starts it with RestoreBackup (api.ts, behind
 * Access, Origin and CSRF like every owner write), and only into an empty store: a new object or a fresh namespace.
 * Until it is done, HomeState refuses every other call (RESTORE_RUNNING) and its tick does nothing.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows
 * from at most RESTORE_STEP_PARTS parts. Each part is read from R2 and checked against the manifest's SHA-256 and row
 * count, then its rows go in with their rowids, are read back and compared byte for byte, and the cursor moves, all in
 * one transaction: a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail
 * the restore; the owner resumes it with the same call.
 *
 * The last step verifies every table's rows against the manifest and writes that to the status. It keeps an
 * AUTOINCREMENT table's sequence at least at the backup's, and moves the attention sequence ATTENTION_SEQUENCE_GAP past
 * every number the backup holds: the lost store went on numbering occurrences after the backup and the personal MCP
 * keeps a cursor of them, so no new occurrence may reuse a number it saw, and its cursor must not be ahead of Home's
 * head. The inbox's item numbers (M-<n>, items/schema.ts) move ITEM_NUMBER_GAP past the backup's for the same reason:
 * the owner may have seen numbers the lost store handed out. Website sync receipts stay as the backup holds them
 * (docs/backup.md says what that leaves open). A run of the operation queue the backup holds unfinished ends `lost`
 * (`restored`): the lost store may have sent or ended it since, so it is never continued. Then the store backs itself up
 * at once.
 */
import type { CopyFacts } from '@ziyixi/backup-copy';
import type { BackupRestore, BackupStatus } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { ATTENTION_SEQUENCE_KEY } from './attention-state.ts';
import { homeSecondCopy, homeVerification } from './backup-overview.ts';
import {
  BACKUP_FORMAT, BACKUP_KEY, backupStatus, CONTINUE_MS, LATEST, MANIFEST, RESTORE_KEY, rowLine, SCHEMA_VERSION, sha256Hex,
  storeIsEmpty, storeTables, type BackupStorage,
} from './backup.ts';
import { endRestoredRuns } from './guardrails/ledger.ts';
import { ITEMS_TABLE } from './items/schema.ts';
import { iso, isoOrNull, isTimestamp } from './time.ts';

/** Row JSON a step loads (at least one part), from at most RESTORE_STEP_PARTS parts: R2 reads count as subrequests. */
export const RESTORE_STEP_BYTES = 4 << 20;
export const RESTORE_STEP_PARTS = 20;
/**
 * Attention occurrence numbers a restored store skips: far more new occurrences than Home records in years (a few a
 * day), and far below the sequence's 2^31 bound.
 */
export const ATTENTION_SEQUENCE_GAP = 1_000_000;
/** Item numbers a restored store skips: far more items than Home opens between two backups, and still short to say. */
export const ITEM_NUMBER_GAP = 10_000;
export const RESTORE_RETRY_MS = 30_000;
export const RESTORE_MAX_ERRORS = 3;
/** What HomeState throws for every other call while a restore is unfinished (api.ts answers RESTORE_RUNNING). */
export const RESTORE_RUNNING = 'restore_running';
const PREFIX = /^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/;

interface Part { key: string; rows: number; sha256: string }
/** A table of the manifest; `sequence` is an AUTOINCREMENT table's at the backup. */
interface Table { name: string; columns: string[]; rows: number; parts: Part[]; sequence: number | null }
export interface Verification { name: string; expected: number; restored: number; ok: boolean }
export interface RestoreState {
  backup: string;
  phase: 'running' | 'done' | 'failed';
  started_at: number;
  finished_at: number | null;
  backup_created_at: string;
  schema_version: number;
  tables: Table[];
  /** The next part to load. */
  next: { table: number; part: number };
  /** Rows loaded and read back, by table. */
  loaded: Record<string, number>;
  errors: number;
  error_code: string;
  verification: Verification[] | null;
}

/** RestoreBackup's refusals; api.ts maps each to its reason. */
export type RestoreRefusal = 'invalid_backup' | 'backup_not_found' | 'backup_unsupported' | 'store_not_empty' | 'restore_running';
export type StartedRestore = { readonly ok: true } | { readonly ok: false; readonly code: RestoreRefusal };

class RestoreFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'RestoreFailure';
    this.code = code;
  }
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ restore: fields }));
}

export function restoreState(storage: BackupStorage): RestoreState | undefined {
  return storage.kv.get<RestoreState>(RESTORE_KEY);
}

/** A restore that has not finished, failed included: HomeState refuses other calls until it is done. */
export function restoreUnfinished(storage: BackupStorage): boolean {
  const state = restoreState(storage);
  return state !== undefined && state.phase !== 'done';
}

function restoreView(state: RestoreState): BackupRestore {
  const total = state.tables.reduce((sum, table) => sum + table.parts.length, 0);
  const loaded = state.tables.slice(0, state.next.table).reduce((sum, table) => sum + table.parts.length, 0) + state.next.part;
  return {
    backup: state.backup, phase: state.phase, started_at: iso(state.started_at), finished_at: isoOrNull(state.finished_at),
    backup_created_at: state.backup_created_at, loaded_part_count: Math.min(loaded, total), part_count: total,
    error_code: state.error_code,
    tables: (state.verification ?? []).map((item) => ({ table: item.name, expected_row_count: item.expected, restored_row_count: item.restored })),
  };
}

/**
 * GetBackupStatus: the daily job's facts, its second copy (`copy`, second-copy.ts, at `now`), its last verification and
 * the last restore into this store.
 */
export function backupStatusView(storage: BackupStorage, bucket: R2Bucket | undefined, copy: CopyFacts, now: number): BackupStatus {
  const facts = backupStatus(storage, bucket).facts;
  const restore = restoreState(storage);
  // OPTIONAL fields added to a published message: written when known, left out otherwise (never null).
  const verification = homeVerification(facts?.verify);
  return {
    name: 'backupStatus',
    job: facts?.status ?? null,
    last_backup_at: isoOrNull(facts?.last_backup_at),
    last_backup: facts?.last_key ?? '',
    restore: restore === undefined ? null : restoreView(restore),
    second_copy: homeSecondCopy(copy, now),
    ...(verification === null ? {} : { verification }),
  };
}

const refused = (code: RestoreRefusal): StartedRestore => ({ ok: false, code });

/** An unfinished restore: resumed for the same backup (or none named; a failed one runs again), refused for another. */
function resume(storage: BackupStorage, backup: string): StartedRestore | null {
  const current = restoreState(storage);
  if (!current || current.phase === 'done') return null;
  if (backup !== '' && current.backup !== backup) return refused('restore_running');
  if (current.phase === 'failed') storage.kv.put(RESTORE_KEY, { ...current, phase: 'running', errors: 0, error_code: '' });
  return { ok: true };
}

interface Manifest {
  format?: unknown;
  schema_version?: unknown;
  created_at?: unknown;
  tables?: { name: string; columns: string[]; rows: number; parts: Part[]; sequence?: number | null }[];
}

/**
 * Starts (or resumes) the restore of `backup`, a prefix like `backups/2026-11-28T054700Z/`, or of the newest complete
 * one (latest.json) when it is empty: only into an empty store, from a complete backup whose tables and columns this
 * release has. The caller arms the Alarm when it starts.
 */
export async function startRestore(storage: BackupStorage, bucket: R2Bucket | undefined, named: string, now: number): Promise<StartedRestore> {
  if (named !== '' && !PREFIX.test(named)) return refused('invalid_backup');
  const resumed = resume(storage, named);
  if (resumed) return resumed;
  if (!storeIsEmpty(storage.sql)) return refused('store_not_empty');
  if (!bucket) return refused('backup_not_found');
  let backup = named;
  if (backup === '') {
    const latest = await bucket.get(LATEST);
    const key: unknown = latest === null ? null : await latest.json<{ key?: unknown }>().then((value) => value.key, () => null);
    if (typeof key !== 'string' || !PREFIX.test(key)) return refused('backup_not_found');
    backup = key;
  }
  const object = await bucket.get(backup + MANIFEST);
  if (!object) return refused('backup_not_found');
  let manifest: Manifest;
  try { manifest = await object.json(); } catch { return refused('backup_unsupported'); }
  if (manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.tables) || !isTimestamp(manifest.created_at)) return refused('backup_unsupported');
  // A backup newer than this release: deploy the release that made it first.
  if (typeof manifest.schema_version !== 'number' || manifest.schema_version > SCHEMA_VERSION) return refused('backup_unsupported');
  const columnsOf = new Map(storeTables(storage.sql).map((table) => [table.name, table.columns]));
  for (const table of manifest.tables) {
    const columns = columnsOf.get(table.name);
    if (!columns || table.columns[0] !== 'rowid' || !table.columns.every((column) => columns.includes(column))) return refused('backup_unsupported');
  }
  const tables: Table[] = manifest.tables.map((table) => ({ name: table.name, columns: table.columns, rows: table.rows,
    parts: table.parts, sequence: table.sequence ?? null }));
  if (tables.some((table) => table.parts.some((part) => !part.key.startsWith(backup)))) return refused('backup_unsupported');
  // Other calls ran while the backup was read: check again, with nothing awaited until the state is stored.
  const raced = resume(storage, backup);
  if (raced) return raced;
  if (!storeIsEmpty(storage.sql)) return refused('store_not_empty');
  const state: RestoreState = { backup, phase: 'running', started_at: now, finished_at: null, backup_created_at: manifest.created_at,
    schema_version: manifest.schema_version, tables, next: { table: 0, part: 0 }, loaded: {}, errors: 0, error_code: '', verification: null };
  storage.kv.put(RESTORE_KEY, state);
  log({ started: backup, parts: tables.reduce((sum, table) => sum + table.parts.length, 0) });
  return { ok: true };
}

/** A part's text, checked against its SHA-256 and row count. */
async function readPart(bucket: R2Bucket, part: Part): Promise<string[]> {
  const object = await bucket.get(part.key);
  if (!object) throw new RestoreFailure('part_missing');
  const data = new Uint8Array(await object.arrayBuffer());
  if (await sha256Hex(data) !== part.sha256) throw new RestoreFailure('part_hash_mismatch');
  let text: string;
  try {
    text = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  } catch { throw new RestoreFailure('part_unreadable'); }
  const lines = text.split('\n').filter(Boolean);
  if (lines.length !== part.rows) throw new RestoreFailure('part_rows_mismatch');
  return lines;
}

function decodeValue(value: unknown): SqlStorageValue {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'object' && 'blob' in value && typeof value.blob === 'string')
    return Uint8Array.from(atob(value.blob), (character) => character.charCodeAt(0)).buffer;
  throw new RestoreFailure('part_unreadable');
}

/** Inserts a part's rows with their rowids and reads them back: the same bytes, or the transaction rolls back. */
function load(storage: BackupStorage, table: Table, lines: string[]): void {
  let rows: unknown[][];
  try { rows = lines.map((line) => JSON.parse(line) as unknown[]); } catch { throw new RestoreFailure('part_unreadable'); }
  const columns = table.columns.map((column) => `"${column}"`).join(',');
  const insert = `INSERT INTO "${table.name}"(${columns}) VALUES (${table.columns.map(() => '?').join(',')})`;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== table.columns.length) throw new RestoreFailure('part_unreadable');
    const values = row.map(decodeValue);
    try { storage.sql.exec(insert, ...values); }
    catch { throw new RestoreFailure('insert_failed'); }
  }
  const first = rows[0]?.[0];
  const last = rows.at(-1)?.[0];
  const stored = [...storage.sql.exec(`SELECT ${columns} FROM "${table.name}" WHERE rowid >= ? AND rowid <= ? ORDER BY rowid`,
    first as number, last as number).raw()].map(rowLine);
  if (stored.join('\n') !== lines.join('\n')) throw new RestoreFailure('row_mismatch');
}

/** Runs the restore's next step; answers when the next one is due, or null when it is done or failed. */
export async function restoreStep(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<number | null> {
  const state = restoreState(storage);
  if (state?.phase !== 'running') return null;
  try {
    if (!bucket) throw new RestoreFailure('backup_not_found');
    let budget = RESTORE_STEP_BYTES;
    let reads = 0;
    while (budget > 0 && reads < RESTORE_STEP_PARTS && state.next.table < state.tables.length) {
      const table = state.tables[state.next.table];
      const part = table?.parts[state.next.part];
      if (!table || !part) {
        state.next = { table: state.next.table + 1, part: 0 };
        continue;
      }
      reads += 1;
      const lines = await readPart(bucket, part);
      const next = { table: state.next.table, part: state.next.part + 1 };
      const loaded = { ...state.loaded, [table.name]: (state.loaded[table.name] ?? 0) + lines.length };
      storage.transactionSync(() => {
        load(storage, table, lines);
        storage.kv.put(RESTORE_KEY, { ...state, next, loaded, errors: 0 });
      });
      state.next = next;
      state.loaded = loaded;
      state.errors = 0;
      budget -= lines.reduce((sum, line) => sum + line.length + 1, 0);
    }
    if (state.next.table < state.tables.length) return now + CONTINUE_MS;
    finish(storage, state, now);
    return null;
  } catch (error) {
    const code = error instanceof RestoreFailure ? error.code : 'storage_error';
    const latest = restoreState(storage) ?? state;
    const errors = latest.errors + 1;
    const failed = errors >= RESTORE_MAX_ERRORS;
    log({ error: code, errors, ...(failed ? { failed: latest.backup } : {}) });
    storage.kv.put(RESTORE_KEY, { ...latest, errors, error_code: code, ...(failed ? { phase: 'failed', finished_at: now } : {}) });
    return failed ? null : now + RESTORE_RETRY_MS;
  }
}

function count(sql: SqlStorage, table: string): number {
  return sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`).one().n;
}

/** The verification, the sequences that must not go back and the backup's fresh start, in one transaction. */
function finish(storage: BackupStorage, state: RestoreState, now: number): void {
  const verification: Verification[] = state.tables.map((table) => {
    const restored = count(storage.sql, table.name);
    return { name: table.name, expected: table.rows, restored, ok: restored === table.rows };
  });
  const ok = verification.every((item) => item.ok);
  storage.transactionSync(() => {
    // Never below the backup's sequence: rows after its last one may have been numbered already.
    for (const table of state.tables) {
      if (table.sequence === null) continue;
      storage.sql.exec('DELETE FROM sqlite_sequence WHERE name = ?', table.name);
      storage.sql.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, max((SELECT coalesce(max(rowid), 0) FROM "${table.name}"), ?))`,
        table.name, table.sequence);
    }
    // Past every occurrence number the backup holds (its head and its rows), by the gap: see the file's comment.
    const head = storage.sql.exec<{ n: number }>(`SELECT max(
        coalesce((SELECT CAST(doc AS INTEGER) FROM state WHERE key = ?), 0),
        coalesce((SELECT max(occurrence_seq) FROM attention_occurrences), 0)) AS n`, ATTENTION_SEQUENCE_KEY).one().n;
    storage.sql.exec(`INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
    ATTENTION_SEQUENCE_KEY, String(head + ATTENTION_SEQUENCE_GAP), now);
    // Past every item number the backup holds (its sequence and its rows), by the gap, even when it holds none.
    const items = storage.sql.exec<{ n: number }>(`SELECT max(
        coalesce((SELECT seq FROM sqlite_sequence WHERE name = ?), 0),
        coalesce((SELECT max(number) FROM ${ITEMS_TABLE}), 0)) AS n`, ITEMS_TABLE).one().n;
    storage.sql.exec('DELETE FROM sqlite_sequence WHERE name = ?', ITEMS_TABLE);
    storage.sql.exec('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', ITEMS_TABLE, items + ITEM_NUMBER_GAP);
    // A run the backup holds unfinished is never continued (guardrails/ledger.ts): the source may have run it since.
    endRestoredRuns(storage.sql, now);
    storage.kv.delete(BACKUP_KEY);
    storage.kv.put(RESTORE_KEY, { ...state, phase: ok ? 'done' : 'failed', finished_at: now, verification,
      error_code: ok ? '' : 'verification_failed' });
  });
  log({ [ok ? 'done' : 'failed']: state.backup, rows: verification.reduce((sum, item) => sum + item.restored, 0) });
}
