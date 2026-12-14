/**
 * The pure parts of the daily D1 -> R2 backup (runtime/backup.ts runs it).
 */

export const BACKUP_FORMAT = 'todofy-d1-backup-v1';
export const BACKUP_ROOT = 'backups/';
export const MANIFEST = 'manifest.json';
export const KEEP_RECENT = 7;
export const KEEP_WEEKS = 6;
export const RUN_HOUR = 10; // UTC, every day

const encoder = new TextEncoder();

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function timestamp(seconds: number): string {
  const d = new Date(seconds * 1000);
  return (
    `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`
  );
}

/**
 * The first 10:00 UTC strictly after `now`; with `skipToday` (after a backup), not on `now`'s
 * UTC day, so a backup that finished early in the day is not repeated hours later.
 */
export function nextRun(now: number, skipToday = false): number {
  const d = new Date(now * 1000);
  let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), RUN_HOUR, 0, 0) / 1000;
  if (at <= now || skipToday) at += 86_400;
  return Math.trunc(at);
}

export function jobPrefix(now: number): string {
  const d = new Date(now * 1000);
  return (
    `${BACKUP_ROOT}${String(d.getUTCFullYear()).padStart(4, '0')}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z/`
  );
}

export function partKey(prefix: string, table: string, seq: number): string {
  return `${prefix}${table}/${String(seq).padStart(5, '0')}.ndjson.gz`;
}

function isoWeekKey(day: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const isoYear = date.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${isoYear}-${week}`;
}

/**
 * The complete backups (prefixes under BACKUP_ROOT) retention keeps: the KEEP_RECENT newest, and
 * the newest of each of the KEEP_WEEKS newest ISO weeks of their job start.
 */
export function retained(complete: readonly string[]): Set<string> {
  const newest = [...complete].sort((a, b) => (b < a ? -1 : b > a ? 1 : 0));
  const kept = new Set<string>(newest.slice(0, KEEP_RECENT));
  const weeks = new Set<string>();
  for (const prefix of newest) {
    const day = prefix.slice(BACKUP_ROOT.length, BACKUP_ROOT.length + 10);
    const week = isoWeekKey(day);
    if (!weeks.has(week) && weeks.size < KEEP_WEEKS) {
      weeks.add(week);
      kept.add(prefix);
    }
  }
  return kept;
}

/**
 * Prefixes to delete once `current` is complete: every complete one `retained` does not keep
 * (`current` counts), and every incomplete one older than `current`.
 */
export function expiredPrefixes(prefixes: readonly string[], complete: ReadonlySet<string>, current: string): string[] {
  const older = prefixes.filter((prefix) => prefix < current).sort();
  const kept = retained([current, ...older.filter((prefix) => complete.has(prefix))]);
  return older.filter((prefix) => !kept.has(prefix));
}

/** Consecutive runs of `rows` with at most `limit` flagged rows each. */
export function* slices<T>(rows: readonly T[], flagged: (row: T) => boolean, limit: number): Generator<T[]> {
  let start = 0;
  let count = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row !== undefined && flagged(row)) {
      if (count === limit) {
        yield rows.slice(start, index);
        start = index;
        count = 0;
      }
      count += 1;
    }
  }
  if (start < rows.length) {
    yield rows.slice(start);
  }
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** One gzip NDJSON part, compressed as rows arrive (the raw lines are never kept whole). */
export class Part {
  rows = 0;
  rawBytes = 0;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private compressed: Promise<ArrayBuffer> | null = null;

  private ensureStream(): WritableStreamDefaultWriter<Uint8Array> {
    if (this.writer !== null) return this.writer;
    const stream = new CompressionStream('gzip');
    this.writer = stream.writable.getWriter();
    this.compressed = new Response(stream.readable).arrayBuffer();
    return this.writer;
  }

  async add(values: readonly unknown[]): Promise<void> {
    const line = encoder.encode(`${JSON.stringify(values)}\n`);
    this.rawBytes += line.byteLength;
    this.rows += 1;
    await this.ensureStream().write(line);
  }

  async finish(): Promise<{ data: Uint8Array; sha256: string }> {
    const writer = this.ensureStream();
    await writer.close();
    const data = new Uint8Array(await (this.compressed ?? Promise.resolve(new ArrayBuffer(0))));
    this.writer = null;
    this.compressed = null;
    return { data, sha256: await sha256Hex(data) };
  }
}

export interface PartEntry {
  readonly key: string;
  readonly rows: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface TableEntry {
  readonly name: string;
  readonly columns: string[];
  readonly key: string[];
  readonly max_rowid: number;
  readonly rows: number;
  readonly bytes: number;
  readonly parts: PartEntry[];
}

export function tableEntry(input: {
  readonly name: string;
  readonly columns: readonly string[];
  readonly key: readonly string[];
  readonly maxRowid: number;
  readonly parts: readonly PartEntry[];
}): TableEntry {
  return {
    name: input.name,
    columns: [...input.columns],
    key: [...input.key],
    max_rowid: input.maxRowid,
    rows: input.parts.reduce((sum, part) => sum + part.rows, 0),
    bytes: input.parts.reduce((sum, part) => sum + part.bytes, 0),
    parts: [...input.parts],
  };
}

export function manifest(input: {
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly schemaVersion: string;
  readonly tables: readonly TableEntry[];
}): Uint8Array {
  const document = {
    format: BACKUP_FORMAT,
    started_at: timestamp(input.startedAt),
    created_at: timestamp(input.finishedAt),
    schema_version: input.schemaVersion,
    tables: input.tables,
  };
  return encoder.encode(JSON.stringify(document, null, 1));
}
