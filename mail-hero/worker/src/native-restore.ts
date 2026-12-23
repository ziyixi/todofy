/**
 * Mail Hero comes back by itself (docs/native-backup.md「自动恢复」). A coordinator that never took a mail asks its
 * Dropbox namespace, through Storage, for a complete snapshot before it takes the first one: on a new account that is
 * everything the lost one had. It puts the newest one back, into an empty database and an empty mail bucket only: first
 * the mail files, then the database a page at a time, last the coordinator's own rows, so that no row names a file that
 * is not there and no job runs before its rows are.
 *
 * Until it knows that there is nothing to come back from, or everything is back, the coordinator holds: no mail is taken
 * (the sender's server tries again), nothing is changed, parsed, delivered, cleaned up or backed up. Storage answers
 * nothing about the namespace before its owner connected Dropbox; however long that takes, it is asked again, because a
 * store that opened empty could not be restored any more. What was delivered comes back as delivered and is never sent
 * again; what waited comes back with its event ID and frozen bytes, so a target that has it already recognises it.
 *
 * A step is one Alarm's work and is safe to take again: a file is written over itself, a row that is there is left. Its
 * state is the object's key-value storage, which no snapshot holds.
 */
import type { CopyKv } from '@ziyixi/backup-copy';
import type { CapacityLedger } from './capacity.ts';
import { archiveDeletions, ARCHIVE_BATCH, type Deletion } from './deletion-journal.ts';
import type { NativeBackupFile } from './native-backup-format.ts';
import {
  CopyError,
  isCopied,
  listOn,
  newestOf,
  openFile,
  readJson,
  readSnapshot,
  type Copies,
  type Listing,
  type MailFile,
  type Snapshot,
} from './native-restore-copy.ts';
import type { Env } from './types.ts';

export const RESTORE_KEY = 'restore';
const NEXT_MS = 1000;
/** A failed step is taken again this long after it, twice; then, and while Storage cannot answer, only so often. */
const RETRY_MS = 60_000;
const WAIT_MS = 5 * 60_000;
const WAITS: readonly string[] = ['storage_not_connected', 'storage_restoring', 'caller_not_allowed'];
/** One Alarm begins no further group of files, or page of rows, after this long or this many bytes. */
const STEP_MS = 10_000;
const STEP_BYTES = 32 * 1024 * 1024;
const PAGES_PER_STEP = 5;
/** Files put back at the same time. */
const GROUP = 6;
/** One D1 batch carries at most about this much. */
const BATCH_BYTES = 1024 * 1024;

type Phase = 'look' | 'files' | 'rows' | 'end' | 'done';
interface RestoreState extends Listing {
  phase: Phase;
  prefix: string | null;
  /** The next file or page of the phase. */
  at: number;
  /** Mail files the copy does not hold, or holds damaged: their rows come back without them. */
  missing: number;
  next_at: number;
  errors: number;
  /** Why the last step has to be taken again. */
  code: string | null;
}
/** What the status tells of a restore: why it stands still (null while it goes on), and the files it could not find. */
export interface RestoreFacts {
  readonly holds: boolean;
  readonly code: string | null;
  readonly missing: number;
}

const begun = (now: number): RestoreState => ({
  phase: 'look',
  cursor: '',
  found: [],
  prefix: null,
  at: 0,
  missing: 0,
  next_at: now,
  errors: 0,
  code: null,
});

/** Rows that others refer to come before them; the tables a later migration adds come after these. */
const TABLES = [
  'webhook_endpoints',
  'endpoint_revisions',
  'messages',
  'message_search',
  'deliveries',
  'delivery_attempts',
  'ingest_receipts',
  'ui_actions',
  'audit_log',
  'maintenance',
  'alerts',
];
const SETTINGS = 'app_settings';
/** D1's own list, and the counters its triggers keep as the rows come. */
const NOT_COPIED = ['d1_migrations', 'app_counters'];
/** Where the maintenance pass is in listings of the lost account's bucket. */
const OLD_BUCKET = ['gc:parsed/', 'gc:payload/', 'raw_reconcile_cursor'];
const TABLE_PATH = /^database\/([a-zA-Z_][a-zA-Z0-9_]*)\/(\d+)\.json$/;
const SEQUENCE = 'intake_control';

type Row = Record<string, string | number | null>;
interface Control {
  readonly jobs: Row[];
  readonly ingress_reservations: Row[];
  readonly uploads: Row[];
  readonly capacity: Row[];
  readonly allocations: Row[];
}
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? (value as Row[]) : []);
const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(',');
const marks = (names: readonly string[]): string => names.map(() => '?').join(',');

/** The pages in the order their rows can be inserted in, without the tables that are not copied. */
export function pagesInOrder(pages: readonly NativeBackupFile[]): NativeBackupFile[] {
  const place = (path: string): readonly [number, number] => {
    const [, table = '', offset] = TABLE_PATH.exec(path) ?? [];
    const known = TABLES.indexOf(table);
    return [table === SETTINGS ? TABLES.length + 1 : known < 0 ? TABLES.length : known, Number(offset)];
  };
  return pages
    .filter(({ path }) => !NOT_COPIED.includes(TABLE_PATH.exec(path)?.[1] ?? ''))
    .sort((a, b) => {
      const [[tableA, offsetA], [tableB, offsetB]] = [place(a.path), place(b.path)];
      return tableA - tableB || (tableA === TABLES.length ? a.path.localeCompare(b.path) : offsetA - offsetB);
    });
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ restore: fields }));
}

export class NativeRestore {
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;
  private readonly capacity: CapacityLedger;
  /** The snapshot under way, read once in this object's life. */
  private snapshot: Snapshot | null = null;
  constructor(storage: DurableObjectStorage, env: Env, capacity: CapacityLedger) {
    this.storage = storage;
    this.env = env;
    this.capacity = capacity;
    const state = this.read();
    if (env.BACKUP_COPIES === undefined) {
      // The way out for its owner when a copy cannot be read: without the binding there is nothing to wait for.
      if (state !== undefined && state.phase !== 'done') {
        this.end(state, 'given_up');
        this.save(state);
      }
    } else if (state === undefined && this.untouched()) this.save(begun(Date.now()));
  }
  private get kv(): CopyKv {
    return this.storage.kv;
  }
  private read(): RestoreState | undefined {
    return this.kv.get<RestoreState>(RESTORE_KEY);
  }
  private save(state: RestoreState): void {
    this.kv.put(RESTORE_KEY, state);
  }
  /** No mail was ever reserved and the bucket was never measured. */
  private untouched(): boolean {
    const [row] = this.storage.sql
      .exec<{ n: number }>(`SELECT initialized+(SELECT value FROM ${SEQUENCE} WHERE id=1) n FROM capacity_control`)
      .toArray();
    return row?.n === 0;
  }

  /** Whether everything else waits: it is not known yet if there is something to restore, or it is not all back. */
  holds(): boolean {
    const phase = this.read()?.phase;
    return phase !== undefined && phase !== 'done';
  }
  due(): number {
    return this.read()?.next_at ?? Infinity;
  }
  facts(): RestoreFacts | null {
    const state = this.read();
    return state === undefined ? null : { holds: this.holds(), code: state.code, missing: state.missing };
  }

  /** The step due at `now`, if any. */
  async step(now: number): Promise<void> {
    const state = this.read();
    if (state === undefined || state.phase === 'done' || state.next_at > now) return;
    try {
      await this.take(state, this.env.BACKUP_COPIES as Copies);
      Object.assign(state, { errors: 0, code: null, next_at: Date.now() + NEXT_MS });
    } catch (error) {
      const code = error instanceof CopyError ? error.message : 'step_failed';
      if (code !== state.code) log({ waits: code, phase: state.phase, at: state.at });
      if (code === 'cursor_invalid') state.cursor = '';
      state.errors += 1;
      state.code = code;
      state.next_at = Date.now() + (WAITS.includes(code) || state.errors > 2 ? WAIT_MS : RETRY_MS);
    }
    this.save(state);
  }

  private end(state: RestoreState, outcome: string): void {
    log({ [outcome]: state.prefix, missing: state.missing });
    Object.assign(state, { phase: 'done', code: null, found: [] });
    this.snapshot = null;
  }
  private next(state: RestoreState, phase: Phase): void {
    Object.assign(state, { phase, at: 0 });
  }

  private async take(state: RestoreState, copies: Copies): Promise<void> {
    if (state.phase === 'look') return this.look(state, copies);
    const snapshot = (this.snapshot ??= await readSnapshot(copies, state.prefix ?? ''));
    if (state.phase === 'files') return this.files(state, copies, snapshot);
    if (state.phase === 'rows') return this.rows(state, copies, snapshot);
    await this.finish(copies, snapshot);
    this.end(state, 'restored');
  }

  private async look(state: RestoreState, copies: Copies): Promise<void> {
    if (state.cursor === '' && !(await this.empty())) {
      this.end(state, 'store_not_empty');
      return;
    }
    if (state.cursor === '') state.found = [];
    if (!(await listOn(copies, state))) return;
    // Only a successful listing proves that an authorized namespace is empty.
    if (state.found.length === 0) {
      this.end(state, 'no_copy');
      return;
    }
    state.prefix = await newestOf(copies, state.found);
    this.next(state, 'files');
    log({ found: state.prefix });
  }
  /** No mail; a target its owner has set up already (deploy/configure-webhook.mjs) stays beside the ones that come back. */
  private async empty(): Promise<boolean> {
    const mail = await this.env.DB.prepare('SELECT 1 FROM messages LIMIT 1').first();
    return mail === null && (await this.env.MAIL_STORE.list({ limit: 1 })).objects.length === 0;
  }

  private async files(state: RestoreState, copies: Copies, { mail }: Snapshot): Promise<void> {
    const began = Date.now();
    for (let bytes = 0; bytes < STEP_BYTES && Date.now() - began < STEP_MS;) {
      const group = mail.slice(state.at, state.at + GROUP);
      const put = await Promise.allSettled(group.map((file) => this.putBack(copies, file)));
      for (const outcome of put) if (outcome.status === 'rejected') throw outcome.reason;
      state.missing += put.filter((outcome) => outcome.status === 'fulfilled' && !outcome.value).length;
      state.at += group.length;
      bytes += group.reduce((sum, file) => sum + file.bytes, 0);
      if (state.at >= mail.length) {
        this.next(state, 'rows');
        return;
      }
      this.save(state);
    }
  }
  /** Puts one mail file under its key, checked by R2 as it arrives; false when the copy does not hold these bytes. */
  private async putBack(copies: Copies, file: MailFile): Promise<boolean> {
    const { path, bytes, sha256, key, options } = file;
    const body = await openFile(copies, path, bytes);
    if (body === null) return false;
    const fixed = new FixedLengthStream(bytes);
    const abort = new AbortController();
    const [sent, stored] = await Promise.allSettled([
      body.pipeTo(fixed.writable, { signal: abort.signal }),
      this.env.MAIL_STORE.put(key, fixed.readable, { ...options, sha256 }).catch((error: unknown) => {
        // R2 can refuse before reading. Release the blocked writer so the Alarm can retry this group.
        abort.abort();
        void fixed.readable.cancel().catch(() => undefined);
        throw error;
      }),
    ]);
    if (sent.status === 'fulfilled' && stored.status === 'fulfilled') return true;
    // A copy with other bytes stays so: waiting for it would hold all other mail back.
    if (await isCopied(copies, file)) throw new CopyError('file_not_stored');
    return false;
  }

  private async rows(state: RestoreState, copies: Copies, snapshot: Snapshot): Promise<void> {
    if (state.at === 0) await this.sameSchema(copies, snapshot);
    const pages = pagesInOrder(snapshot.pages);
    const began = Date.now();
    for (let taken = 0; taken < PAGES_PER_STEP && Date.now() - began < STEP_MS; taken++) {
      const page = pages[state.at];
      if (page === undefined) {
        this.next(state, 'end');
        return;
      }
      const value = (await readJson(copies, snapshot.prefix, page)) as { table: string; rows: unknown };
      const expected = TABLE_PATH.exec(page.path)?.[1];
      if (!expected || value.table !== expected || !Array.isArray(value.rows)) throw new CopyError('file_invalid');
      await this.insert(expected, rowsOf(value.rows));
      state.at += 1;
      this.save(state);
    }
  }
  /** The rows of a database that had a migration this release does not know wait for the release that does. */
  private async sameSchema(copies: Copies, { prefix, pages }: Snapshot): Promise<void> {
    if ((await this.columnsOf('d1_migrations')).length === 0) return;
    const here = await this.env.DB.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
    const known = new Set(here.results.map(({ name }) => name));
    for (const page of pages.filter(({ path }) => path.startsWith('database/d1_migrations/'))) {
      const { rows } = (await readJson(copies, prefix, page)) as { rows: unknown };
      if (rowsOf(rows).some(({ name }) => !known.has(String(name)))) throw new CopyError('schema_newer');
    }
  }
  private async columnsOf(table: string): Promise<string[]> {
    const { results } = await this.env.DB.prepare(`PRAGMA table_info("${table}")`).all<{ name: string }>();
    return results.map(({ name }) => name);
  }
  /** Inserts a page's rows with the columns this release knows; a table that is gone since keeps none. */
  private async insert(table: string, rows: readonly Row[]): Promise<void> {
    const known = await this.columnsOf(table);
    const wanted = rows.filter((row) => table !== 'maintenance' || !OLD_BUCKET.includes(String(row.id)));
    let batch: D1PreparedStatement[] = [];
    let size = 0;
    for (const row of known.length === 0 ? [] : wanted) {
      const columns = Object.keys(row).filter((name) => known.includes(name));
      const values = columns.map((name) => row[name] ?? null);
      const text =
        table === SETTINGS
          ? `UPDATE ${SETTINGS} SET ${columns.map((name) => `"${name}"=?`).join(',')} WHERE id=1`
          : `INSERT OR IGNORE INTO "${table}"(${quoted(columns)}) VALUES(${marks(columns)})`;
      batch.push(this.env.DB.prepare(text).bind(...values));
      size += values.reduce<number>((sum, value) => sum + String(value).length, 0);
      if (size < BATCH_BYTES) continue;
      await this.env.DB.batch(batch);
      [batch, size] = [[], 0];
    }
    if (batch.length > 0) await this.env.DB.batch(batch);
  }

  /** The deletions the snapshot carried, for a later rollback of the database, and the coordinator's own rows. */
  private async finish(copies: Copies, { prefix, cutSeq, control, deletions }: Snapshot): Promise<void> {
    const rows = (await readJson(copies, prefix, control)) as Control;
    const { items } = (await readJson(copies, prefix, deletions)) as { items: Deletion[] };
    if (this.env.BACKUP_STORE !== undefined)
      for (let at = 0; at < items.length; at += ARCHIVE_BATCH)
        await archiveDeletions(
          this.env.BACKUP_STORE,
          `restored-${prefix.split('/')[2] ?? ''}-${String(at / ARCHIVE_BATCH)}`,
          items.slice(at, at + ARCHIVE_BATCH),
        );
    this.storage.transactionSync(() => {
      this.own(
        'jobs',
        rowsOf(rows.jobs).map((job) => ({ ...job, run_started: null })),
      );
      this.own('ingress_reservations', rowsOf(rows.ingress_reservations));
      this.own('ingest_uploads', rowsOf(rows.uploads));
      this.own('capacity_control', rowsOf(rows.capacity));
      this.own('capacity_allocations', rowsOf(rows.allocations));
      this.capacity.recount();
      // The next mail continues the sequence, so the copy knows the snapshots before it as its own.
      this.storage.sql.exec(`UPDATE ${SEQUENCE} SET value=? WHERE id=1`, cutSeq);
      // The repair pass comes first: it schedules whatever waits.
      this.storage.sql.exec('UPDATE control SET value=? WHERE id=1', Date.now());
    });
  }
  /** Inserts rows of one of the coordinator's own tables, with the columns this release knows. */
  private own(table: string, rows: readonly Row[]): void {
    const { sql } = this.storage;
    const known = sql
      .exec<{ name: string }>(`PRAGMA table_info(${table})`)
      .toArray()
      .map(({ name }) => name);
    for (const row of rows) {
      const columns = Object.keys(row).filter((name) => known.includes(name));
      const values = columns.map((name) => row[name] ?? null);
      sql.exec(`INSERT OR REPLACE INTO ${table}(${quoted(columns)}) VALUES(${marks(columns)})`, ...values);
    }
  }
}
