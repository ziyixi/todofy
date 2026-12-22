/**
 * PianoState's tables (../../docs/design.md "Storage"), over worker-kit's metered store. All of them are the owner's data
 * and in every backup. Rows hold titles and notes: nothing here logs.
 */
import type { Stroke_Color as Color } from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { Piece_State as State, type Piece_Kind as Kind } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { MeteredStore } from '@ziyixi/worker-kit/store';
import { before } from './checks.ts';
import { DAY_MS } from './limits.ts';

const FIRST: readonly string[] = [
  // `place_page` is 0 for a piece without a place; `file_sizes` is a JSON list.
  `CREATE TABLE IF NOT EXISTS pieces (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    composer TEXT NOT NULL,
    kind INTEGER NOT NULL,
    file_sizes TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    state INTEGER NOT NULL,
    beats_per_minute INTEGER NOT NULL,
    beats_per_bar INTEGER NOT NULL,
    skip_repeats INTEGER NOT NULL,
    bar_number_offset INTEGER NOT NULL,
    place_page INTEGER NOT NULL,
    place_x INTEGER NOT NULL,
    place_y INTEGER NOT NULL,
    opened_at INTEGER,
    notes_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS parts (
    piece TEXT NOT NULL,
    part INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (piece, part)
  ) WITHOUT ROWID`,
  // `seq` is the order in which passages and lines came.
  `CREATE TABLE IF NOT EXISTS passages (
    piece TEXT NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    start_page INTEGER NOT NULL,
    start_x INTEGER NOT NULL,
    start_y INTEGER NOT NULL,
    end_page INTEGER NOT NULL,
    end_x INTEGER NOT NULL,
    end_y INTEGER NOT NULL,
    beats_per_minute INTEGER NOT NULL,
    rounds INTEGER NOT NULL,
    practiced_at INTEGER,
    PRIMARY KEY (piece, id)
  ) WITHOUT ROWID`,
  // `coordinates` is a JSON list, at most 32 KB for the longest line.
  `CREATE TABLE IF NOT EXISTS strokes (
    piece TEXT NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    page INTEGER NOT NULL,
    system_y INTEGER NOT NULL,
    color INTEGER NOT NULL,
    width INTEGER NOT NULL,
    points INTEGER NOT NULL,
    coordinates TEXT NOT NULL,
    PRIMARY KEY (piece, id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS practice_days (
    piece TEXT NOT NULL,
    device TEXT NOT NULL,
    day TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    PRIMARY KEY (piece, device, day)
  ) WITHOUT ROWID`,
  // A row for every device that counted anything; `seconds` is a JSON list of every bar's, at most 220 KB.
  `CREATE TABLE IF NOT EXISTS bar_counts (
    piece TEXT NOT NULL,
    device TEXT NOT NULL,
    seconds TEXT NOT NULL,
    PRIMARY KEY (piece, device)
  ) WITHOUT ROWID`,
  // Files to delete from the bucket once `due_at` passed.
  `CREATE TABLE IF NOT EXISTS leftovers (prefix TEXT PRIMARY KEY, due_at INTEGER NOT NULL) WITHOUT ROWID`,
];
/** The statements of every version of the schema, the first one first; a change of a table adds one. */
const SCHEMA = [FIRST];
export const SCHEMA_VERSION = SCHEMA.length;

/** The `meta` rows a new object makes itself and no backup holds. */
export const OWN_META = ['schema_version', 'uid'] as const;

/** The tables with rows of one piece. */
const PIECE_TABLES = ['parts', 'passages', 'strokes', 'practice_days', 'bar_counts'] as const;

type Row = Record<string, SqlStorageValue>;

export interface PieceRow extends Row {
  id: string;
  title: string;
  composer: string;
  kind: Kind;
  file_sizes: string;
  size_bytes: number;
  state: State;
  beats_per_minute: number;
  beats_per_bar: number;
  skip_repeats: number;
  bar_number_offset: number;
  place_page: number;
  place_x: number;
  place_y: number;
  opened_at: number | null;
  notes_revision: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}
export interface PartRow extends Row {
  part: number;
  bytes: number;
  sha256: string;
}
/** A passage as a page sends it. */
export interface PassageRow extends Row {
  id: string;
  start_page: number;
  start_x: number;
  start_y: number;
  end_page: number;
  end_x: number;
  end_y: number;
  beats_per_minute: number;
  rounds: number;
  practiced_at: number | null;
}
/** A line as a page sends it. */
export interface StrokeRow extends Row {
  id: string;
  page: number;
  system_y: number;
  color: Color;
  width: number;
  points: number;
  coordinates: string;
}
export interface DayRow extends Row {
  device: string;
  day: string;
  seconds: number;
}
export interface Leftover extends Row {
  prefix: string;
  due_at: number;
}

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    // No call of this app logs its answer: each one names what it makes, so repeating it changes nothing more.
    super(sql, { requestTtlMs: DAY_MS });
  }

  /** Creates or upgrades the schema, and names a new store. */
  migrate(): void {
    this.upgradeSchema(SCHEMA);
    if (this.uid() === '') this.rename();
  }

  /** The store's name (Shelf.uid). */
  uid(): string {
    return this.getMeta('uid') ?? '';
  }

  /** The store gets another name: its revisions count something else than what the devices have seen. */
  rename(): void {
    this.setMeta('uid', crypto.randomUUID());
  }

  /** The place after the last one in a table's order. */
  private nextSeq(table: 'passages' | 'strokes', piece: string): number {
    return this.count(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM ${table} WHERE piece = ?`, piece);
  }

  // ---- the shelf -----------------------------------------------------------------------------------------------------

  /** Every piece, the one opened last first, the never opened after them; then the deleted ones, the last one first. */
  pieces(): PieceRow[] {
    return this.all<PieceRow>(
      `SELECT * FROM pieces ORDER BY deleted_at IS NOT NULL, deleted_at DESC, opened_at DESC, created_at DESC, id`,
    );
  }

  piece(id: string): PieceRow | undefined {
    return this.one<PieceRow>(`SELECT * FROM pieces WHERE id = ?`, id);
  }

  /** How many pieces there are, the deleted ones included. */
  pieceCount(): number {
    return this.count(`SELECT COUNT(*) AS n FROM pieces`);
  }

  /** How many stand on the shelf. */
  shelfCount(): number {
    return this.count(`SELECT COUNT(*) AS n FROM pieces WHERE deleted_at IS NULL`);
  }

  putPiece(row: PieceRow): void {
    this.putRow('pieces', row);
  }

  parts(piece: string): PartRow[] {
    return this.all<PartRow>(`SELECT part, bytes, sha256 FROM parts WHERE piece = ? ORDER BY part`, piece);
  }

  /** Notes a part that came, which is a change of the piece. */
  putPart(piece: string, { part, bytes, sha256 }: PartRow, now: number): void {
    this.putRow('parts', { piece, part, bytes, sha256 });
    this.run(`UPDATE pieces SET updated_at = ? WHERE id = ?`, now, piece);
  }

  /** The parts of every piece whose files are still on their way. */
  partsOnTheWay(): { piece: string; part: number }[] {
    return this.all(
      `SELECT piece, part FROM parts WHERE piece IN (SELECT id FROM pieces WHERE state = ?) ORDER BY piece, part`,
      State.UPLOADING,
    );
  }

  /** Forgets the parts of the files on their way: after a restore nobody knows whether the bucket has them. */
  forgetPartsOnTheWay(): void {
    this.run(`DELETE FROM parts WHERE piece IN (SELECT id FROM pieces WHERE state = ?)`, State.UPLOADING);
  }

  // ---- the notes -----------------------------------------------------------------------------------------------------

  /** A piece's passages in the order they were made. */
  passages(piece: string): PassageRow[] {
    return this.all<PassageRow>(`SELECT * FROM passages WHERE piece = ? ORDER BY seq`, piece);
  }

  passage(piece: string, id: string): PassageRow | undefined {
    return this.one<PassageRow>(`SELECT * FROM passages WHERE piece = ? AND id = ?`, piece, id);
  }

  /**
   * Puts a passage in; whether that changed anything. Of two devices the one that practised it last says how it is,
   * however late its word comes, and the larger count of rounds stays.
   */
  putPassage(piece: string, row: PassageRow): boolean {
    const kept = this.passage(piece, row.id);
    const newer = kept !== undefined && before(row.practiced_at, kept.practiced_at) ? kept : row;
    const next = { ...newer, rounds: Math.max(row.rounds, kept?.rounds ?? 0) };
    if (kept !== undefined && Object.entries(next).every(([name, value]) => kept[name] === value)) return false;
    this.putRow('passages', { ...next, piece, seq: kept?.['seq'] ?? this.nextSeq('passages', piece) });
    return true;
  }

  passageCount(piece: string): number {
    return this.count(`SELECT COUNT(*) AS n FROM passages WHERE piece = ?`, piece);
  }

  /** A piece's lines in the order they were written. */
  strokes(piece: string): StrokeRow[] {
    return this.all<StrokeRow>(
      `SELECT id, page, system_y, color, width, points, coordinates FROM strokes WHERE piece = ? ORDER BY seq`,
      piece,
    );
  }

  /** Adds the lines that are not there yet; whether there was one. */
  addStrokes(piece: string, rows: readonly StrokeRow[]): boolean {
    let seq = rows.length === 0 ? 0 : this.nextSeq('strokes', piece);
    let written = 0;
    for (const { id, page, system_y: system, color, width, points, coordinates } of rows) {
      written += this.run(
        `INSERT OR IGNORE INTO strokes (piece, id, seq, page, system_y, color, width, points, coordinates)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...[piece, id, seq, page, system, color, width, points, coordinates],
      );
      seq += 1;
    }
    return written > 0;
  }

  /** How many lines a piece has, and how many points they have together. */
  strokeCounts(piece: string): { readonly lines: number; readonly points: number } {
    const query = `SELECT COUNT(*) AS lines, COALESCE(SUM(points), 0) AS points FROM strokes WHERE piece = ?`;
    return this.one<{ lines: number; points: number }>(query, piece) ?? { lines: 0, points: 0 };
  }

  /** Takes passages or lines away; whether one was there. */
  remove(table: 'passages' | 'strokes', piece: string, ids: readonly string[]): boolean {
    let written = 0;
    for (const id of ids) written += this.run(`DELETE FROM ${table} WHERE piece = ? AND id = ?`, piece, id);
    return written > 0;
  }

  /** What every device counted, by its name; its days oldest first. */
  practiceDays(piece: string): DayRow[] {
    return this.all<DayRow>(
      `SELECT device, day, seconds FROM practice_days WHERE piece = ? ORDER BY device, day`,
      piece,
    );
  }

  dayCount(piece: string, device: string): number {
    return this.count(`SELECT COUNT(*) AS n FROM practice_days WHERE piece = ? AND device = ?`, piece, device);
  }

  /** Keeps a day's seconds unless as many are kept; whether that changed anything. */
  growDay(piece: string, { device, day, seconds }: DayRow): boolean {
    if (seconds === 0) return false;
    const written = this.run(
      `INSERT INTO practice_days (piece, device, day, seconds) VALUES (?, ?, ?, ?)
        ON CONFLICT (piece, device, day) DO UPDATE SET seconds = excluded.seconds
        WHERE excluded.seconds > practice_days.seconds`,
      ...[piece, device, day, seconds],
    );
    return written > 0;
  }

  /** The devices that counted, with the seconds of every bar. */
  barCounts(piece: string): { device: string; seconds: string }[] {
    return this.all(`SELECT device, seconds FROM bar_counts WHERE piece = ? ORDER BY device`, piece);
  }

  bars(piece: string, device: string): number[] | undefined {
    const query = `SELECT seconds FROM bar_counts WHERE piece = ? AND device = ?`;
    const row = this.one<{ seconds: string }>(query, piece, device);
    return row === undefined ? undefined : (JSON.parse(row.seconds) as number[]);
  }

  putBars(piece: string, device: string, seconds: readonly number[]): void {
    this.putRow('bar_counts', { piece, device, seconds: JSON.stringify(seconds) });
  }

  deviceCount(piece: string): number {
    return this.count(`SELECT COUNT(*) AS n FROM bar_counts WHERE piece = ?`, piece);
  }

  // ---- cleaning up ---------------------------------------------------------------------------------------------------

  /** The piece that waits longest to go: since it was deleted, or since anything of its files on their way came. */
  firstToGo(): { id: string; since: number } | undefined {
    return this.one(
      `SELECT id, COALESCE(deleted_at, updated_at) AS since FROM pieces
        WHERE deleted_at IS NOT NULL OR state = ? ORDER BY since, id LIMIT 1`,
      State.UPLOADING,
    );
  }

  leave(leftover: Leftover): void {
    this.putRow('leftovers', leftover);
  }

  firstLeftover(): Leftover | undefined {
    return this.one<Leftover>(`SELECT * FROM leftovers ORDER BY due_at, prefix LIMIT 1`);
  }

  dropLeftover(prefix: string): void {
    this.run(`DELETE FROM leftovers WHERE prefix = ?`, prefix);
  }

  /** Removes a piece and its notes for good. */
  purge(piece: string): void {
    this.run(`DELETE FROM pieces WHERE id = ?`, piece);
    for (const table of PIECE_TABLES) this.run(`DELETE FROM ${table} WHERE piece = ?`, piece);
  }
}
