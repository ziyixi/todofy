/**
 * ApiState's tables (../../docs/design.md "Storage"), over worker-kit's metered store. `programs` is the owner's and in
 * every backup; `calls` and `answers` are what the programs did lately and in none. Answers hold what an app said:
 * nothing here logs.
 */
import { MeteredStore } from '@ziyixi/worker-kit/store';
import type { StoredGrant } from './grants.ts';
import { ANSWERS_KEPT_MS, CALLS_KEPT_MS, CALLS_MAX, DAY_MS, FULL_DATABASE_BYTES } from './limits.ts';

const FIRST: readonly string[] = [
  // `granted` is a StoredGrant as JSON; `digest` the SHA-256 of the key.
  `CREATE TABLE IF NOT EXISTS programs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    granted TEXT NOT NULL,
    stopped INTEGER NOT NULL,
    digest TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    key_created_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // `status` is 0 while a call runs; `refusal` is empty for a call that reached the app.
  `CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY,
    program TEXT NOT NULL,
    method TEXT NOT NULL,
    at INTEGER NOT NULL,
    status INTEGER NOT NULL,
    refusal TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    replayed INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS calls_of_program ON calls (program, id)`,
  // One row for each Idempotency-Key; `status` is 0 while no answer is kept.
  `CREATE TABLE IF NOT EXISTS answers (
    program TEXT NOT NULL,
    key TEXT NOT NULL,
    call INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    at INTEGER NOT NULL,
    status INTEGER NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (program, key)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS answers_by_call ON answers (call)`,
];
/** The statements of every version of the schema, the first one first; a change of a table adds one. */
const SCHEMA = [FIRST];
export const SCHEMA_VERSION = SCHEMA.length;
/** What the programs did lately: no backup holds it. */
export const PASSING_TABLES = ['answers', 'calls'] as const;

type Row = Record<string, SqlStorageValue>;

export interface Program {
  readonly id: string;
  readonly title: string;
  readonly granted: StoredGrant;
  readonly stopped: boolean;
  readonly digest: string;
  readonly created_at: number;
  readonly key_created_at: number;
}
export interface ListedProgram extends Program {
  readonly last_call_at: number | null;
}
export interface CallRow extends Row {
  id: number;
  program: string;
  method: string;
  at: number;
  status: number;
  refusal: string;
  duration_ms: number;
  replayed: number;
}
export interface AnswerRow extends Row {
  call: number;
  fingerprint: string;
  status: number;
  type: string;
  body: string;
}

/** A row as SQLite holds it. */
type Stored<T extends Program> = Omit<T, 'granted' | 'stopped'> & { granted: string; stopped: number };

const programOf = <T extends Program>(row: Stored<T>) => ({
  ...row,
  granted: JSON.parse(row.granted) as StoredGrant,
  stopped: row.stopped === 1,
});

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    // The app logs no answer of its own API: each call names what it makes, so repeating it changes nothing more.
    super(sql, { requestTtlMs: DAY_MS });
  }

  migrate(): void {
    this.upgradeSchema(SCHEMA);
  }

  // ---- programs ------------------------------------------------------------------------------------------------------

  program(id: string): Program | undefined {
    const row = this.one<Stored<Program>>(`SELECT * FROM programs WHERE id = ?`, id);
    return row === undefined ? undefined : programOf(row);
  }

  /** Every program, the newest first, with the time of its last call among those kept. */
  programs(): ListedProgram[] {
    return this.all<Stored<ListedProgram>>(
      `SELECT *, (SELECT at FROM calls WHERE program = programs.id ORDER BY calls.id DESC LIMIT 1) AS last_call_at
        FROM programs ORDER BY created_at DESC, id`,
    ).map(programOf);
  }

  programCount(): number {
    return this.count(`SELECT COUNT(*) AS n FROM programs`);
  }

  putProgram({ id, title, granted, stopped, digest, created_at: made, key_created_at: keyed }: Program): void {
    const row = { id, title, granted: JSON.stringify(granted), stopped: stopped ? 1 : 0, digest };
    this.putRow('programs', { ...row, created_at: made, key_created_at: keyed });
  }

  /** Removes a program and the answers kept for it; whether it was there. */
  deleteProgram(id: string): boolean {
    this.run(`DELETE FROM answers WHERE program = ?`, id);
    return this.run(`DELETE FROM programs WHERE id = ?`, id) > 0;
  }

  /** No program may call: after a restore, a key taken back since the backup would open again. */
  stopEveryProgram(): void {
    this.run(`UPDATE programs SET stopped = 1`);
  }

  // ---- calls ---------------------------------------------------------------------------------------------------------

  /** Notes a call and forgets the oldest over CALLS_MAX; its number. */
  addCall(call: Pick<CallRow, 'program' | 'method' | 'at'> & Partial<CallRow>): number {
    const { program, method, at, status = 0, refusal = '', replayed = 0 } = call;
    const row = this.one<{ id: number }>(
      `INSERT INTO calls (program, method, at, status, refusal, duration_ms, replayed) VALUES (?, ?, ?, ?, ?, 0, ?)
        RETURNING id`,
      ...[program, method, at, status, refusal, replayed],
    );
    const id = row?.id ?? 0;
    this.forgetUntil(id - CALLS_MAX);
    return id;
  }

  endCall(id: number, status: number, durationMs: number): void {
    this.run(`UPDATE calls SET status = ?, duration_ms = ? WHERE id = ?`, status, durationMs, id);
  }

  /** The calls before number `before`, the newest first: a program's, or everyone's for ''. */
  calls(program: string, { before, since, limit }: { before: number; since: number; limit: number }): CallRow[] {
    const of = program === '' ? '' : 'program = ? AND ';
    return this.all<CallRow>(
      `SELECT * FROM calls WHERE ${of}id < ? AND at >= ? ORDER BY id DESC LIMIT ?`,
      ...(program === '' ? [] : [program]),
      ...[before, since, limit],
    );
  }

  callsSince(at: number): number {
    return this.count(`SELECT COUNT(*) AS n FROM calls WHERE at >= ?`, at);
  }

  // ---- answers -------------------------------------------------------------------------------------------------------

  /** What is known of the call a program numbered `key`. */
  answer(program: string, key: string, now: number): AnswerRow | undefined {
    return this.one<AnswerRow>(
      `SELECT call, fingerprint, status, type, body FROM answers WHERE program = ? AND key = ? AND at > ?`,
      ...[program, key, now - ANSWERS_KEPT_MS],
    );
  }

  /** Notes that the call a program numbered `key` runs. */
  expectAnswer(program: string, key: string, call: Pick<AnswerRow, 'call' | 'fingerprint'> & { at: number }): void {
    this.putRow('answers', { program, key, ...call, status: 0, type: '', body: '' });
  }

  /** In a full database the row stays as it is: the number is known, and how the call ended is not. */
  keepAnswer(call: number, { status, type, body }: Pick<AnswerRow, 'status' | 'type' | 'body'>): void {
    if (this.sql.databaseSize > FULL_DATABASE_BYTES) return;
    this.run(`UPDATE answers SET status = ?, type = ?, body = ? WHERE call = ?`, status, type, body, call);
  }

  /** The call may be made again under its number. */
  forgetAnswer(call: number): void {
    this.run(`DELETE FROM answers WHERE call = ?`, call);
  }

  // ---- cleaning up ---------------------------------------------------------------------------------------------------

  /** Not their answers: those keep a call from being made twice, for as long as it was promised. */
  private forgetUntil(id: number): void {
    if (id <= 0) return;
    this.run(`DELETE FROM calls WHERE id <= ?`, id);
  }

  /** Deletes what is older than it is kept. */
  clean(now: number): void {
    this.run(`DELETE FROM calls WHERE at < ?`, now - CALLS_KEPT_MS);
    this.run(`DELETE FROM answers WHERE at <= ?`, now - ANSWERS_KEPT_MS);
  }
}
