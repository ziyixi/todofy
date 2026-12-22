/**
 * The metered SQLite store of an owner app's Durable Object (Mailsort, Watch, Recall): the base class each app's
 * `Store` extends with its own schema, migrations, tables and retention. It holds what those stores shared:
 *
 * - the row meter: every statement through `all`, `one`, `run` and `count` runs to its end, and its cursor's rows read
 *   and written are added to the meter (`takeMeter`, the workerd tests' row budgets). A store that also charges the
 *   rows to a budget of its own overrides `counted` and calls this one;
 * - the `meta` key-value table (`getMeta`, `setMeta`, `deleteMeta`), and in it how far the schema is (`upgradeSchema`);
 * - a whole row written over the one with its key (`putRow`);
 * - the newest few error codes, newest first and each once, in meta's `recent_errors` (`errors`, `pushError`);
 * - the AIP-155 request log, the `requests` table: a mutation's answer kept under its request ID and answered again
 *   for `requestTtlMs` (`request`, `putRequest`), under the app's column names.
 *
 * The app's schema creates both tables and its retention deletes old request rows. Statements outside the meter (a
 * migration's) use `sql` directly. Synchronous (the Durable Object's SQL API), so the writes of one `transactionSync`
 * are atomic. Nothing here logs: rows hold the owner's data.
 */

/** A value a statement binds. */
export type SqlValue = string | number | null | ArrayBuffer;

/** Rows read and written since the meter was last taken (cursor.rowsRead and rowsWritten, summed). */
export interface RowMeter {
  read: number;
  written: number;
}

/** A request log entry: the method that answered, the resource it named and its answer (wire JSON). */
export interface LoggedRequest extends Record<string, SqlStorageValue> {
  rpc: string;
  resource: string;
  response: string;
}

/** The request log's columns for the method, the answer and the time it was answered (ms); its key is `request_id`. */
export interface RequestColumns {
  readonly rpc: string;
  readonly response: string;
  readonly at: string;
}

export interface MeteredStoreOptions {
  /** How long a request ID is answered again (AIP-155), ms. */
  readonly requestTtlMs: number;
  /** The request log's column names; `rpc`, `response` and `at` when not given. */
  readonly requestColumns?: RequestColumns;
  /** How many error codes `pushError` keeps; 8 when not given. */
  readonly errorsKept?: number;
}

const COLUMNS: RequestColumns = { rpc: 'rpc', response: 'response', at: 'at' };
const ERRORS_KEPT = 8;

/** `column` as `name` in a result row. */
function selected(column: string, name: string): string {
  return column === name ? column : `${column} AS ${name}`;
}

export class MeteredStore {
  /** The rows read and written since the meter was last taken. */
  protected meter: RowMeter = { read: 0, written: 0 };
  protected readonly sql: SqlStorage;
  private readonly requestTtlMs: number;
  private readonly errorsKept: number;
  private readonly requestQuery: string;
  private readonly requestInsert: string;

  constructor(sql: SqlStorage, options: MeteredStoreOptions) {
    this.sql = sql;
    this.requestTtlMs = options.requestTtlMs;
    this.errorsKept = options.errorsKept ?? ERRORS_KEPT;
    const { rpc, response, at } = options.requestColumns ?? COLUMNS;
    this.requestQuery =
      `SELECT ${selected(rpc, 'rpc')}, resource, ${selected(response, 'response')} FROM requests ` +
      `WHERE request_id = ? AND ${at} > ?`;
    this.requestInsert = `INSERT OR REPLACE INTO requests (request_id, ${rpc}, resource, ${response}, ${at}) VALUES (?, ?, ?, ?, ?)`;
  }

  /** The rows read and written since the last call (the workerd tests' row budgets), and a fresh count. */
  takeMeter(): RowMeter {
    const taken = this.meter;
    this.meter = { read: 0, written: 0 };
    return taken;
  }

  /** Adds to the meter (a test hook puts back what its own query read). */
  addMeter(meter: RowMeter): void {
    this.meter.read += meter.read;
    this.meter.written += meter.written;
  }

  /** Counts one statement's rows. */
  protected counted(read: number, written: number): void {
    this.meter.read += read;
    this.meter.written += written;
  }

  /** Runs a statement to its end and counts its rows. */
  // The row type is the caller's statement of the query's columns, as in `all`.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  private exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    params: readonly SqlValue[],
  ): { rows: T[]; written: number } {
    const cursor = this.sql.exec<T>(query, ...params);
    const rows = cursor.toArray();
    this.counted(cursor.rowsRead, cursor.rowsWritten);
    return { rows, written: cursor.rowsWritten };
  }

  all<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlValue[]): T[] {
    return this.exec<T>(query, params).rows;
  }

  // The row type is the caller's statement of the query's columns, as in `all`.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  one<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlValue[]): T | undefined {
    return this.all<T>(query, ...params)[0];
  }

  /** Runs a statement; the rows it wrote. */
  run(query: string, ...params: SqlValue[]): number {
    return this.exec(query, params).written;
  }

  /** The `n` column of a statement's first row (0 when it has none). */
  count(query: string, ...params: SqlValue[]): number {
    return this.one<{ n: number }>(query, ...params)?.n ?? 0;
  }

  /** Writes a whole row of `table`, over the one with its key. */
  protected putRow(table: string, row: Readonly<Record<string, SqlValue>>): void {
    const names = Object.keys(row);
    const places = names.map(() => '?').join(', ');
    this.run(`INSERT OR REPLACE INTO ${table} (${names.join(', ')}) VALUES (${places})`, ...Object.values(row));
  }

  // ---- meta ----------------------------------------------------------------------------------------------------------

  /**
   * Brings the schema to its newest version, as many as there are `versions`: the statements of each one the store does
   * not have yet run in order, and `meta`'s `schema_version` says where it is. Not metered.
   */
  protected upgradeSchema(versions: readonly (readonly string[])[]): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const reached = Number(this.getMeta('schema_version') ?? 0);
    for (const statement of versions.slice(reached).flat()) this.sql.exec(statement);
    if (reached < versions.length) this.setMeta('schema_version', String(versions.length));
    this.takeMeter();
  }

  getMeta(key: string): string | null {
    return this.one<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.run(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  deleteMeta(...keys: string[]): void {
    for (const key of keys) this.run(`DELETE FROM meta WHERE key = ?`, key);
  }

  /** The newest few error codes (newest first). */
  errors(): string[] {
    try {
      const value: unknown = JSON.parse(this.getMeta('recent_errors') ?? '[]');
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }

  /** Puts `code` first among the recent errors (once), keeping the newest `errorsKept`. */
  pushError(code: string): void {
    const codes = [code, ...this.errors().filter((item) => item !== code)].slice(0, this.errorsKept);
    this.setMeta('recent_errors', JSON.stringify(codes));
  }

  // ---- the request log (AIP-155) -------------------------------------------------------------------------------------

  /** The answer logged under `requestId`, while it is answered again. */
  request(requestId: string, now: number): LoggedRequest | undefined {
    return this.one<LoggedRequest>(this.requestQuery, requestId, now - this.requestTtlMs);
  }

  /** Logs a mutation's answer under its request ID (in the mutation's transaction). */
  putRequest(requestId: string, rpc: string, resource: string, response: string, now: number): void {
    this.run(this.requestInsert, requestId, rpc, resource, response, now);
  }
}
