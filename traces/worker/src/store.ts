/**
 * TracesState's tables. `chunks`, `joins`, `requests` and `live` are the days that answer at once: the last LIVE_DAYS,
 * and an older day for a while after somebody asked for it. `days` and `archive` are the index of the archive in R2
 * (archive.ts), and `totals` counts the requests of its days: the only tables a backup holds. Everything else is made
 * again from the archive.
 *
 * A row belongs to the UTC day its export arrived on, so a day is closed the moment the next one begins, and is
 * archived, forgotten and brought back as a whole.
 */
import type { BackupPart } from '@ziyixi/backup-kit';
import { joinKeys, requestsOf, type Chunk, type RequestRow } from './rows.ts';
import type { Span } from './otlp.ts';

const SCHEMA_KEY = 'schema_version';
export const DAY_MS = 86_400_000;
/** How long a day answers at once after it ended. */
export const LIVE_DAYS = 14;
/** A piece of work joins at most this many traces, so one shared ID can never pull the whole store in. */
const MAX_TRACES = 60;
const MAX_KEYS = 50;
export const HOUR_MS = 3_600_000;
/** The longest a step takes. Its export comes at its end, so its row may stand under the day after it started. */
const LONGEST_MS = DAY_MS;

/** Requests whose durations are about as long (traces.query.v2 DurationBand): where each band but the first begins. */
export const BANDS_MS = [10, 100, 1000, 10_000, 60_000] as const;
const BAND = BANDS_MS.map((from) => `(ms >= ${from})`).join(' + ');

/** A day's rows of `totals`, counted from its requests. A cell is [hour since 1970, band, requests, failed, longest]. */
const COUNTED = `SELECT day, service, name, step, json_group_array(json_array(hour, band, n, failed, longest)) AS cells
  FROM (SELECT day, service, name, step, CAST(start_ms / ${HOUR_MS} AS INTEGER) AS hour, ${BAND} AS band,
          count(*) AS n, sum(failed) AS failed, round(max(ms), 1) AS longest
        FROM requests WHERE day = ? GROUP BY 1, 2, 3, 4, 5, 6)
  GROUP BY 1, 2, 3, 4`;

const FIRST_SCHEMA: readonly string[] = [
  // A trace's spans of one export as a JSON array: a row for each would cost ten times the writes, and none is ever
  // read alone.
  `CREATE TABLE chunks (
    day TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    chunk_id TEXT NOT NULL,
    spans TEXT NOT NULL,
    UNIQUE (trace_id, chunk_id)
  )`,
  `CREATE INDEX chunks_day ON chunks (day)`,
  `CREATE TABLE joins (
    key TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    day TEXT NOT NULL,
    PRIMARY KEY (key, trace_id, day)
  ) WITHOUT ROWID`,
  `CREATE INDEX joins_trace ON joins (trace_id)`,
  `CREATE INDEX joins_day ON joins (day)`,
  `CREATE TABLE requests (
    day TEXT NOT NULL,
    start_ms REAL NOT NULL,
    trace_id TEXT NOT NULL,
    span_id TEXT NOT NULL,
    ms REAL NOT NULL,
    service TEXT NOT NULL,
    entry TEXT NOT NULL,
    name TEXT NOT NULL,
    step INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    keys TEXT NOT NULL,
    PRIMARY KEY (day, start_ms, trace_id, span_id)
  ) WITHOUT ROWID`,
  // The days that have rows above. An older day is whole once every part of it is back.
  `CREATE TABLE live (
    day TEXT PRIMARY KEY,
    until_ms INTEGER NOT NULL,
    whole INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE days (
    day TEXT PRIMARY KEY,
    spans INTEGER NOT NULL,
    requests INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    archived_ms INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE archive (
    day TEXT NOT NULL,
    part INTEGER NOT NULL,
    key TEXT NOT NULL,
    rows INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (day, part)
  ) WITHOUT ROWID`,
];

/** Every version of the tables, each made from the one before it. */
const SCHEMAS: readonly (readonly string[])[] = [
  FIRST_SCHEMA,
  [
    `CREATE TABLE totals (
      day TEXT NOT NULL,
      service TEXT NOT NULL,
      name TEXT NOT NULL,
      step INTEGER NOT NULL,
      cells TEXT NOT NULL,
      PRIMARY KEY (day, service, name, step)
    ) WITHOUT ROWID`,
    // Every day archived so far still has its requests here.
    `INSERT INTO totals ${COUNTED.replace('day = ?', 'day IN (SELECT day FROM days)')}`,
    'ALTER TABLE days DROP COLUMN requests',
    'ALTER TABLE days DROP COLUMN failed',
  ],
];
export const SCHEMA_VERSION = SCHEMAS.length;

/** What a backup leaves out: the archive holds it. */
export const LIVE_TABLES: readonly string[] = ['chunks', 'joins', 'requests', 'live'];

type Storage = Pick<DurableObjectStorage, 'sql' | 'kv' | 'transactionSync'>;
type Row = Record<string, SqlStorageValue>;

/** A stretch of time (ms), its end left out. */
export interface Stretch {
  readonly from: number;
  readonly to: number;
}

/** Which requests are meant. */
export interface RequestFilter extends Stretch {
  /** Empty for every service. */
  readonly service: string;
  /** Empty for every name. */
  readonly name: string;
  readonly failedOnly: boolean;
  /** The place of a band, 0 to BANDS_MS.length; null for any duration. */
  readonly band: number | null;
}

/** The requests of one service, name, hour and band. */
export interface Cell {
  readonly service: string;
  readonly name: string;
  readonly step: boolean;
  /** Hours since 1970. */
  readonly hour: number;
  readonly band: number;
  readonly requests: number;
  readonly failed: number;
  readonly longest: number;
}

/** Where a page of requests goes on: after this row of `day`, or with all of the day. */
export interface Place {
  readonly day: string;
  readonly after: Pick<RequestRow, 'start' | 'trace' | 'span'> | null;
}

type TotalsRow = { service: string; name: string; step: number; cells: string };
function cellsOf({ service, name, step, cells }: TotalsRow): Cell[] {
  const rows = JSON.parse(cells) as [hour: number, band: number, requests: number, failed: number, longest: number][];
  return rows.map(([hour, band, requests, failed, longest]) => ({
    service,
    name,
    step: step === 1,
    hour,
    band,
    requests,
    failed,
    longest,
  }));
}

export const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10);
export const dayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`);
/** The newest day that holds what started before `to`. */
export const lastDay = (to: number): string => dayOf(to + LONGEST_MS);

/** Whether some requests, given by their hour and band, are of those a filter means. */
export const matches = (filter: RequestFilter, cell: Pick<Cell, 'service' | 'name' | 'band' | 'failed'>): boolean =>
  (filter.service === '' || cell.service === filter.service) &&
  (filter.name === '' || cell.name === filter.name) &&
  (filter.band === null || cell.band === filter.band) &&
  (!filter.failedOnly || cell.failed > 0);
export const inside = ({ from, to }: Stretch, hour: number): boolean =>
  (hour + 1) * HOUR_MS > from && hour * HOUR_MS < to;

/** Text for the archive: a chunk as one line, its spans' JSON as it is stored. */
export const chunkLine = (trace: string, id: string, spans: string): string =>
  `[${JSON.stringify(trace)},${JSON.stringify(id)},${spans}]`;
export function lineChunk(line: string): Chunk {
  const [trace, id, spans] = JSON.parse(line) as [string, string, readonly Span[]];
  return { trace, id, spans };
}

export class Store {
  private readonly storage: Storage;

  constructor(storage: Storage) {
    this.storage = storage;
  }

  migrate(): void {
    const version = this.storage.kv.get<number>(SCHEMA_KEY) ?? 0;
    if (version === SCHEMA_VERSION) return;
    this.storage.transactionSync(() => {
      for (const statement of SCHEMAS.slice(version).flat()) this.run(statement);
      this.storage.kv.put(SCHEMA_KEY, SCHEMA_VERSION);
    });
  }

  /** The rows of a statement; their type is the caller's statement of its columns. */
  private all<T extends Row>(query: string, ...values: SqlStorageValue[]): T[] {
    return this.storage.sql.exec<T>(query, ...values).toArray();
  }

  private run(query: string, ...values: SqlStorageValue[]): void {
    this.storage.sql.exec(query, ...values);
  }

  private column(query: string, ...values: SqlStorageValue[]): string[] {
    return this.all<{ value: string }>(query, ...values).map(({ value }) => value);
  }

  // ---- the live days --------------------------------------------------------------------------------------------------

  /** Stores the chunks of `day`; a chunk that is there already changes nothing. */
  save(day: string, chunks: readonly Chunk[]): void {
    for (const chunk of chunks) {
      this.run(
        'INSERT OR IGNORE INTO chunks (day, trace_id, chunk_id, spans) VALUES (?,?,?,?)',
        day,
        chunk.trace,
        chunk.id,
        JSON.stringify(chunk.spans),
      );
      for (const key of joinKeys(chunk))
        this.run('INSERT OR IGNORE INTO joins (key, trace_id, day) VALUES (?,?,?)', key, chunk.trace, day);
      this.saveRequests(day, chunk);
    }
  }

  /**
   * The requests of a chunk. A service sends its spans every few seconds, so what a long step called has often arrived
   * before the step itself, and a call that outlives its step arrives after it: both count as failed calls of the step.
   */
  private saveRequests(day: string, chunk: Chunk): void {
    const earlier = this.all<{ service: string; step: string; failed: number }>(
      `SELECT service, step, failed FROM (
         SELECT json_extract(span.value, '$.service') AS service, json_extract(span.value, '$.step') AS step,
           json_extract(span.value, '$.failed') AS failed
         FROM chunks, json_each(chunks.spans) AS span WHERE trace_id = ? AND chunk_id <> ?)
       WHERE failed OR step <> ''`,
      chunk.trace,
      chunk.id,
    ).map((span) => ({ ...span, failed: span.failed === 1 }));
    if (chunk.spans.some((span) => span.failed))
      this.run(
        'UPDATE requests SET errors = ? - failed WHERE day = ? AND trace_id = ?',
        [...earlier, ...chunk.spans].filter((span) => span.failed).length,
        day,
        chunk.trace,
      );
    for (const row of requestsOf(chunk, earlier)) this.saveRequest(day, row);
  }

  private saveRequest(day: string, row: RequestRow): void {
    this.run(
      `INSERT OR IGNORE INTO requests
       (day, start_ms, trace_id, span_id, ms, service, entry, name, step, failed, errors, keys)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      day,
      row.start,
      row.trace,
      row.span,
      row.ms,
      row.service,
      row.entry,
      row.name,
      row.step ? 1 : 0,
      row.failed ? 1 : 0,
      row.errors,
      row.keys.join(' '),
    );
  }

  /** An export that arrived at `now`, in one transaction. */
  receive(chunks: readonly Chunk[], now: number): void {
    if (chunks.length === 0) return;
    const day = dayOf(now);
    this.storage.transactionSync(() => {
      this.keep(day, liveUntil(day), true);
      this.save(day, chunks);
    });
  }

  /** Marks `day` as having rows until `until`; never sooner than it already is. */
  keep(day: string, until: number, whole: boolean): void {
    this.run(
      `INSERT INTO live (day, until_ms, whole) VALUES (?,?,?) ON CONFLICT (day) DO UPDATE
       SET until_ms = max(until_ms, excluded.until_ms), whole = max(whole, excluded.whole)
       WHERE until_ms < excluded.until_ms OR whole < excluded.whole`,
      day,
      until,
      whole ? 1 : 0,
    );
  }

  /** Whether every row of `day` is here. */
  isLive(day: string): boolean {
    return this.all('SELECT 1 AS n FROM live WHERE day = ? AND whole = 1', day).length > 0;
  }

  /** Deletes the rows of one archived day whose time is over. */
  forget(day: string): void {
    this.storage.transactionSync(() => {
      for (const table of LIVE_TABLES) this.run(`DELETE FROM ${table} WHERE day = ?`, day);
    });
  }

  // ---- the archive's index ----------------------------------------------------------------------------------------------

  /** The next chunks of `day` after row `after`, as archive lines of about `bytes` in all; null when there are none. */
  nextLines(day: string, after: number, bytes: number): { lines: string[]; last: number; spans: number } | null {
    const lines: string[] = [];
    let last = after;
    let size = 0;
    let spans = 0;
    const rows = this.storage.sql.exec<{ id: number; trace_id: string; chunk_id: string; spans: string; n: number }>(
      `SELECT rowid AS id, trace_id, chunk_id, spans, json_array_length(spans) AS n
       FROM chunks WHERE day = ? AND rowid > ? ORDER BY rowid`,
      day,
      after,
    );
    for (const row of rows) {
      lines.push(chunkLine(row.trace_id, row.chunk_id, row.spans));
      last = row.id;
      size += row.spans.length;
      spans += row.n;
      if (size >= bytes) break;
    }
    return lines.length === 0 ? null : { lines, last, spans };
  }

  archivePart(day: string, part: number, { key, rows, bytes, sha256 }: BackupPart): void {
    this.run(
      'INSERT OR REPLACE INTO archive (day, part, key, rows, bytes, sha256) VALUES (?,?,?,?,?,?)',
      day,
      part,
      key,
      rows,
      bytes,
      sha256,
    );
  }

  /** Every part of `day` is in the archive. */
  archiveDay(day: string, spans: number, now: number): void {
    this.run('INSERT INTO days (day, spans, archived_ms) VALUES (?,?,?)', day, spans, now);
    this.run(`INSERT INTO totals ${COUNTED}`, day);
  }

  /** The parts of `day`, or of every day, in order. */
  parts(day?: string): BackupPart[] {
    const columns = 'SELECT key, rows, bytes, sha256 FROM archive';
    const order = 'ORDER BY day, part';
    const rows =
      day === undefined ? this.all(`${columns} ${order}`) : this.all(`${columns} WHERE day = ? ${order}`, day);
    return rows as unknown as BackupPart[];
  }

  isArchived(day: string): boolean {
    return this.all('SELECT 1 AS n FROM days WHERE day = ?', day).length > 0;
  }

  archivedDays(): string[] {
    return this.column('SELECT day AS value FROM days ORDER BY day DESC');
  }

  /** The days whose requests are not in `totals`: today, and a closed day until it is archived. */
  private uncounted(): string[] {
    return this.column('SELECT day AS value FROM live WHERE day NOT IN (SELECT day FROM days) ORDER BY day DESC');
  }

  /** The oldest day before `today` that is not in the archive yet. */
  unarchived(today: string): string | undefined {
    return this.column(
      `SELECT day AS value FROM live WHERE day < ? AND day NOT IN (SELECT day FROM days) ORDER BY day LIMIT 1`,
      today,
    )[0];
  }

  /** The newest archived day from `since` on whose rows are not here: a restored store has none. */
  missing(since: string): string | undefined {
    return this.column(
      `SELECT day AS value FROM days
       WHERE day >= ? AND day NOT IN (SELECT day FROM live WHERE whole = 1) ORDER BY day DESC LIMIT 1`,
      since,
    )[0];
  }

  /** An archived day whose time here is over. */
  expired(now: number): string | undefined {
    return this.column(
      `SELECT day AS value FROM live WHERE until_ms < ? AND day IN (SELECT day FROM days) ORDER BY day LIMIT 1`,
      now,
    )[0];
  }

  /** Takes the days before `before` out of the archive's index. */
  dropDays(before: string): void {
    this.storage.transactionSync(() => {
      this.run('DELETE FROM archive WHERE day < ?', before);
      this.run('DELETE FROM days WHERE day < ?', before);
      this.run('DELETE FROM totals WHERE day < ?', before);
    });
  }

  // ---- reading ------------------------------------------------------------------------------------------------------------

  /** The oldest day there is anything of. */
  oldestDay(): string | undefined {
    return this.column('SELECT day AS value FROM days UNION SELECT day FROM live ORDER BY 1 LIMIT 1')[0];
  }

  /** Every request there is, counted. */
  *cells(): Generator<Cell> {
    for (const row of this.storage.sql.exec<TotalsRow>('SELECT * FROM totals')) yield* cellsOf(row);
    for (const day of this.uncounted())
      for (const row of this.storage.sql.exec<TotalsRow>(COUNTED, day)) yield* cellsOf(row);
  }

  /** The newest days, at most `most`, from `last` back, that hold a request the filter means. */
  daysWith(filter: RequestFilter, last: string, most: number): string[] {
    const days = this.uncounted().filter((day) => day <= last && day >= dayOf(filter.from));
    const rows = this.storage.sql.exec<TotalsRow & { day: string }>(
      'SELECT * FROM totals WHERE day BETWEEN ? AND ? ORDER BY day DESC',
      dayOf(filter.from),
      last,
    );
    for (const row of rows) {
      if (days.includes(row.day)) continue;
      if (days.length === most) break;
      if (cellsOf(row).some((cell) => inside(filter, cell.hour) && matches(filter, cell))) days.push(row.day);
    }
    return days.sort().reverse();
  }

  /** The requests of one day the filter means, newest first, from `place` on. */
  requests(filter: RequestFilter, { day, after }: Place, limit: number): RequestRow[] {
    const { from, to, service, name, failedOnly, band } = filter;
    const conditions: readonly (readonly [sql: string, ...values: SqlStorageValue[]])[] = [
      ['day = ? AND start_ms >= ? AND start_ms < ?', day, from, to],
      ...(after === null
        ? []
        : [['(start_ms, trace_id, span_id) < (?, ?, ?)', after.start, after.trace, after.span] as const]),
      ...(service === '' ? [] : [['service = ?', service] as const]),
      ...(name === '' ? [] : [['name = ?', name] as const]),
      ...(failedOnly ? [['failed = 1'] as const] : []),
      ...(band === null ? [] : [[`${BAND} = ?`, band] as const]),
    ];
    const rows = this.all<{ step: number; failed: number; keys: string }>(
      `SELECT trace_id AS trace, span_id AS span, start_ms AS start, ms, service, entry, name, step, failed, errors, keys
       FROM requests WHERE ${conditions.map(([sql]) => sql).join(' AND ')}
       ORDER BY start_ms DESC, trace_id DESC, span_id DESC LIMIT ?`,
      ...conditions.flatMap(([, ...values]) => values),
      limit,
    );
    return rows.map((row) => ({
      ...row,
      step: row.step === 1,
      failed: row.failed === 1,
      keys: row.keys.split(' ').filter(Boolean),
    })) as unknown as RequestRow[];
  }

  /** How many requests the last 24 hours had, and how many failed. */
  recent(now: number): { readonly requests: number; readonly failed: number } {
    const [row] = this.all<{ requests: number; failed: number }>(
      `SELECT count(*) AS requests, coalesce(sum(failed), 0) AS failed FROM requests WHERE day >= ? AND start_ms >= ?`,
      dayOf(now - DAY_MS),
      now - DAY_MS,
    );
    return row ?? { requests: 0, failed: 0 };
  }

  /** Every trace of the work a trace belongs to: those that share an ID with it, those they link to, and so on. */
  related(traceId: string): string[] {
    const known = new Set([traceId]);
    const seen = new Set<string>();
    let next = [traceId];
    while (next.length > 0 && known.size < MAX_TRACES) {
      const found = next.flatMap((trace) => this.joined(trace, seen));
      next = [...new Set(found)].filter((trace) => !known.has(trace)).slice(0, MAX_TRACES - known.size);
      for (const trace of next) known.add(trace);
    }
    return [...known];
  }

  /** The traces one step away from `trace`, through the keys not in `seen` yet. */
  private joined(trace: string, seen: Set<string>): string[] {
    const own = this.column('SELECT DISTINCT key AS value FROM joins WHERE trace_id = ? LIMIT ?', trace, MAX_KEYS);
    const keys = [...own, `trace:${trace}`].filter((key) => !seen.has(key));
    return keys.flatMap((key) => {
      seen.add(key);
      const others = this.column('SELECT DISTINCT trace_id AS value FROM joins WHERE key = ? LIMIT ?', key, MAX_KEYS);
      return key.startsWith('trace:') ? [...others, key.slice('trace:'.length)] : others;
    });
  }

  spansOf(traceIds: readonly string[]): Span[] {
    return traceIds
      .flatMap((trace) => this.column('SELECT spans AS value FROM chunks WHERE trace_id = ?', trace))
      .flatMap((spans) => JSON.parse(spans) as Span[]);
  }
}

/** When a day's rows are no longer needed here. */
export const liveUntil = (day: string): number => dayStart(day) + (LIVE_DAYS + 1) * DAY_MS;
