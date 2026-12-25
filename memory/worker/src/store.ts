/**
 * MemoryState's tables (../../docs/design.md "Storage"): each memory as it is now, each of its revisions, and how often
 * each reader called on each day, over worker-kit's metered store. A change writes the memory and its revision in the
 * caller's transaction. Rows hold what the owner said about their life: nothing here logs.
 */
import { MeteredStore } from '@ziyixi/worker-kit/store';
import { OWNER } from './caller.ts';
import { REVISIONS_KEPT, USE_DAYS_MAX } from './limits.ts';
import { addDays } from './days.ts';

const CONTENT = `summary TEXT NOT NULL,
    topic TEXT NOT NULL,
    kind INTEGER NOT NULL,
    detail TEXT NOT NULL,
    cues TEXT NOT NULL,
    quote TEXT NOT NULL,
    first_day TEXT NOT NULL,
    last_day TEXT NOT NULL,
    newsletter INTEGER NOT NULL,
    mutes TEXT NOT NULL,
    retired INTEGER NOT NULL,
    change INTEGER NOT NULL,
    writer TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    confirmed_at INTEGER NOT NULL`;

/** One list of statements for each version of the schema. */
const SCHEMA: readonly (readonly string[])[] = [
  [
    `CREATE TABLE memories (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, ${CONTENT}) WITHOUT ROWID`,
    `CREATE TABLE revisions (id TEXT NOT NULL, revision INTEGER NOT NULL, ${CONTENT}, PRIMARY KEY (id, revision))
      WITHOUT ROWID`,
    `CREATE INDEX revisions_time ON revisions (updated_at, id, revision)`,
    `CREATE TABLE uses (
      day TEXT NOT NULL,
      reader TEXT NOT NULL,
      lists INTEGER NOT NULL,
      searches INTEGER NOT NULL,
      saves INTEGER NOT NULL,
      PRIMARY KEY (day, reader)
    ) WITHOUT ROWID`,
  ],
  [
    `ALTER TABLE memories ADD COLUMN related TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE memories ADD COLUMN merged_into TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE revisions ADD COLUMN related TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE revisions ADD COLUMN merged_into TEXT NOT NULL DEFAULT ''`,
    `CREATE TABLE memory_links (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id)
    ) WITHOUT ROWID`,
    `CREATE INDEX memory_links_target ON memory_links (target_id, source_id)`,
  ],
];
export const SCHEMA_VERSION = SCHEMA.length;

/** A memory's row, and a revision's. `cues`, `mutes` and `related` are JSON lists. */
export interface MemoryRow extends Record<string, SqlStorageValue> {
  id: string;
  revision: number;
  summary: string;
  topic: string;
  kind: number;
  detail: string;
  cues: string;
  quote: string;
  first_day: string;
  last_day: string;
  newsletter: number;
  mutes: string;
  retired: number;
  change: number;
  writer: string;
  created_at: number;
  updated_at: number;
  confirmed_at: number;
  related: string;
  merged_into: string;
}

export interface UseRow extends Record<string, SqlStorageValue> {
  day: string;
  reader: string;
  lists: number;
  searches: number;
  saves: number;
}
/** What a call was. */
export type Use = 'lists' | 'searches' | 'saves';

/** Where a page of revisions goes on: the last one's time, memory and number. */
export type RevisionCursor = readonly [number, string, number];

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    // The app logs no request IDs: every save may be repeated.
    super(sql, { requestTtlMs: 0 });
  }

  migrate(): void {
    this.upgradeSchema(SCHEMA);
  }

  // ---- memories ------------------------------------------------------------------------------------------------------

  memory(id: string): MemoryRow | undefined {
    return this.one<MemoryRow>(`SELECT * FROM memories WHERE id = ?`, id);
  }

  /** Every memory by name, those that no longer hold included. */
  memories(): MemoryRow[] {
    return this.all<MemoryRow>(`SELECT * FROM memories ORDER BY id`);
  }

  /** Up to `limit` memories by name, after `after`. */
  page(after: string, limit: number): MemoryRow[] {
    return this.all<MemoryRow>(`SELECT * FROM memories WHERE id > ? ORDER BY id LIMIT ?`, after, limit);
  }

  /** Writes a memory, its new revision, and its outgoing links, and forgets the revisions that are too many. */
  put(row: MemoryRow): void {
    this.putRow('memories', row);
    this.putRow('revisions', row);
    this.syncLinks(row.id, JSON.parse(row.related) as string[]);
    this.run(`DELETE FROM revisions WHERE id = ? AND revision <= ?`, row.id, row.revision - REVISIONS_KEPT);
  }

  /** Synchronizes outgoing `memory_links` rows for `sourceId` in the current transaction. */
  syncLinks(sourceId: string, targets: readonly string[]): void {
    this.run(`DELETE FROM memory_links WHERE source_id = ?`, sourceId);
    for (const targetId of targets) {
      this.run(`INSERT INTO memory_links (source_id, target_id) VALUES (?, ?)`, sourceId, targetId);
    }
  }

  /** Outgoing linked memory_ids of `sourceId`, sorted. */
  relatedOf(sourceId: string): string[] {
    return this.all<{ target_id: string }>(
      `SELECT target_id FROM memory_links WHERE source_id = ? ORDER BY target_id`,
      sourceId,
    ).map((row) => row.target_id);
  }

  /** Incoming backlink memory_ids pointing to `targetId`, sorted. */
  referencedBy(targetId: string): string[] {
    return this.all<{ source_id: string }>(
      `SELECT source_id FROM memory_links WHERE target_id = ? ORDER BY source_id`,
      targetId,
    ).map((row) => row.source_id);
  }

  /** Every memory_id participating in at least one outgoing or incoming link (for the L0/L1 `↔` marker). */
  linkedIds(): Set<string> {
    const ids = new Set<string>();
    for (const row of this.all<{ source_id: string; target_id: string }>(
      `SELECT source_id, target_id FROM memory_links`,
    )) {
      ids.add(row.source_id);
      ids.add(row.target_id);
    }
    return ids;
  }

  /** That a memory holds was said again. */
  confirm(id: string, now: number): void {
    this.run(`UPDATE memories SET confirmed_at = ? WHERE id = ?`, now, id);
  }

  /** Deletes a memory, its revisions, and every link from or to it (scrubbing referencing memories' `related`). */
  remove(id: string): void {
    for (const sourceId of this.referencedBy(id)) {
      const source = this.memory(sourceId);
      if (source === undefined) continue;
      const kept = (JSON.parse(source.related) as string[]).filter((target) => target !== id);
      this.run(`UPDATE memories SET related = ? WHERE id = ?`, JSON.stringify(kept), sourceId);
    }
    this.run(`UPDATE memories SET merged_into = '' WHERE merged_into = ?`, id);
    this.run(`DELETE FROM memory_links WHERE source_id = ? OR target_id = ?`, id, id);
    this.run(`DELETE FROM memories WHERE id = ?`, id);
    this.run(`DELETE FROM revisions WHERE id = ?`, id);
  }

  // ---- revisions -----------------------------------------------------------------------------------------------------

  revision(id: string, revision: number): MemoryRow | undefined {
    return this.one<MemoryRow>(`SELECT * FROM revisions WHERE id = ? AND revision = ?`, id, revision);
  }

  /** Up to `limit` revisions, newest first, before the cursor; of one memory, or of all with `id` null. */
  revisions(id: string | null, before: RevisionCursor | null, limit: number): MemoryRow[] {
    const [time, name, number] = before ?? [Number.MAX_SAFE_INTEGER, '', 0];
    const older = `(updated_at, id, revision) < (?, ?, ?)`;
    const order = `ORDER BY updated_at DESC, id DESC, revision DESC LIMIT ?`;
    return id === null
      ? this.all<MemoryRow>(`SELECT * FROM revisions WHERE ${older} ${order}`, time, name, number, limit)
      : this.all<MemoryRow>(
          `SELECT * FROM revisions WHERE id = ? AND ${older} ${order}`,
          id,
          time,
          name,
          number,
          limit,
        );
  }

  // ---- how it is used ------------------------------------------------------------------------------------------------

  /** Counts one call of `reader`, and forgets the counts that are too old. */
  /** Whether there is any memory, a retired one included. */
  holdsAny(): boolean {
    return this.one('SELECT 1 AS found FROM memories LIMIT 1') !== undefined;
  }

  countUse(day: string, reader: string, use: Use): void {
    const one = (kind: Use): number => (kind === use ? 1 : 0);
    this.run(
      `INSERT INTO uses (day, reader, lists, searches, saves) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (day, reader) DO UPDATE SET ${use} = ${use} + 1`,
      day,
      reader,
      one('lists'),
      one('searches'),
      one('saves'),
    );
    this.run(`DELETE FROM uses WHERE day < ?`, addDays(day, -USE_DAYS_MAX));
  }

  uses(start: string, end: string): UseRow[] {
    return this.all<UseRow>(`SELECT * FROM uses WHERE day BETWEEN ? AND ? ORDER BY day, reader`, start, end);
  }

  /** The last day anyone but the owner read, or null before the first. */
  lastRead(): string | null {
    const read = `SELECT MAX(day) AS day FROM uses WHERE reader != ? AND lists + searches > 0`;
    return this.one<{ day: string | null }>(read, OWNER)?.day ?? null;
  }

  /** Whether the week that starts on `monday` has been tidied; says from now on that it has. */
  startTidying(monday: string): boolean {
    if ((this.getMeta('tidied_week') ?? '') >= monday) return false;
    this.setMeta('tidied_week', monday);
    return true;
  }
}
