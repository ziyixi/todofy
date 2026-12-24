/**
 * Deletion, the retention window and the alarm's bounded work (../../docs/design.md §2.3, §5.4).
 *
 * DeletePage is one transaction of a few rows, however many visits the page has: the page row and its index row go,
 * its totals leave its site and the running counters, and one tombstone `pages/<page id>` is committed to the feed.
 * From then on the page's visits and documents join no live page, so they are gone from the API, the search and the
 * feed at once; right after it the page's texts leave R2 (deletes are free and write no row, and the blob route reads
 * R2 without asking the object), and the alarm removes the rows later (PURGE_BATCH rows a run). A whole site goes the
 * same way, page by page (forget.ts).
 *
 * The retention window (Settings.text_retention_days) is not a deletion: Cloudflare keeps a rolling window of texts and
 * the Dropbox archive keeps every one. A snapshot captured before the window leaves R2 only when its
 * page is live and the archive confirmed holding it (backup.ts archiveConfirmations: the backup connected and not
 * failing, its blob written to this connection with Dropbox's content hash, the day file that names it written since,
 * and state.json past its seq). Its document row stays, marked archived, with its seq: no tombstone, nothing in the feed
 * or the archive changes, and the blob route answers 410 for it. Pages and visits are never removed by it.
 *
 * The alarm runs once a day (ALARM_HOUR_UTC), and a minute later again while work is left: the pages a press marked
 * (forget.ts), the purges, the small tables' cleanup, the index budget, which moves the oldest pages' texts out of the
 * index (their title and URL stay; R2 and every archive keep the text) while the index holds over
 * INDEXED_TEXT_BUDGET_BYTES of text or the database passes STORAGE_HIGH_MIB, and, after the archive's pass, the
 * retention step. Deletions, purges, demotions and retention write rows, so they stop for the day once today's rows
 * written reach MAINTENANCE_ROW_LIMIT, leaving the rest of the daily budget to uploads, and go on the next day.
 */
import { archiveConfirmations } from './backup.ts';
import { deleteBlobs } from './blobs.ts';
import { deleteIndexRow, indexOverBudget, markOldestIndexed, writeIndexRow } from './fts.ts';
import {
  ALARM_HOUR_UTC,
  DAY,
  DEMOTE_BATCH,
  HOUR,
  INDEXED_TEXT_BUDGET_BYTES,
  MAINTENANCE_ROW_LIMIT,
  MIB,
  PURGE_BATCH,
  RETENTION_BATCH,
  RETENTION_SCAN,
  STORAGE_HIGH_MIB,
} from './limits.ts';
import { readRetention } from './settings.ts';
import { utcDay, type DocumentRow, type PageRow, type Store } from './store.ts';

/** Deletes a live page and answers its rowid (null when there is none); runs inside the caller's transaction. */
export function deletePage(store: Store, pageId: string, now: number): number | null {
  const page = store.one<PageRow>(`SELECT * FROM pages WHERE id = ?`, pageId);
  if (page === undefined) return null;
  deleteIndexRow(store, page.rowid);
  store.run(`DELETE FROM pages WHERE rowid = ?`, page.rowid);
  if (store.one(`SELECT 1 AS x FROM pages WHERE host_key = ? LIMIT 1`, page.host_key) === undefined) {
    store.run(`DELETE FROM sites WHERE host_key = ?`, page.host_key);
  } else {
    // Only a removed boundary needs a new time. The archive rebuilds sites from the surviving visits.
    store.run(
      `UPDATE sites SET visit_count = max(0, visit_count - ?), focus_seconds = max(0, focus_seconds - ?),
       first_visit_ms = CASE WHEN first_visit_ms = ? THEN
         (SELECT min(first_visit_ms) FROM pages WHERE host_key = sites.host_key AND visit_count > 0)
         ELSE first_visit_ms END,
       last_visit_ms = CASE WHEN last_visit_ms = ? THEN
         (SELECT max(last_visit_ms) FROM pages WHERE host_key = sites.host_key AND visit_count > 0)
         ELSE last_visit_ms END
       WHERE host_key = ?`,
      page.visit_count,
      page.focus_seconds,
      page.first_visit_ms,
      page.last_visit_ms,
      page.host_key,
    );
  }
  const seqs = store.seqs();
  store.run(
    `INSERT INTO tombstones (id, seq, seq_ms, page_id) VALUES (?, ?, ?, ?)`,
    crypto.randomUUID(),
    seqs.next(),
    now,
    page.id,
  );
  seqs.commit();
  store.run(`INSERT INTO purges (page_rowid, page_id, started_ms) VALUES (?, ?, ?)`, page.rowid, page.id, now);
  // Its texts that only the archive holds leave that total too (reads the page's own snapshots, once per deletion).
  const archived = store.count(
    `SELECT count(*) AS n FROM documents WHERE page_rowid = ? AND archived_ms IS NOT NULL`,
    page.rowid,
  );
  store.addCounters({
    page_count: -1,
    visit_count: -page.visit_count,
    document_count: -page.document_count,
    indexed_text_bytes: -page.text_indexed,
    archived_count: -archived,
  });
  return page.rowid;
}

/**
 * The R2 objects of the deleted pages' texts, right after their deletion (at most PURGE_BATCH texts for each page; the
 * alarm's purge deletes any left, and again those whose delete failed here). Reads only.
 */
export async function deletePageBlobs(store: Store, bucket: R2Bucket, pageRowids: readonly number[]): Promise<void> {
  const documents = store.all<Pick<DocumentRow, 'blob_path' | 'screenshot_path'>>(
    `SELECT blob_path, screenshot_path FROM documents
     WHERE page_rowid IN (SELECT value FROM json_each(?)) AND archived_ms IS NULL LIMIT ?`,
    JSON.stringify(pageRowids),
    PURGE_BATCH * pageRowids.length,
  );
  if (documents.length === 0) return;
  try {
    await deleteBlobs(
      bucket,
      documents.flatMap((row) => [row.blob_path, ...(row.screenshot_path === '' ? [] : [row.screenshot_path])]),
    );
  } catch {
    // The alarm's purge deletes them before their rows.
  }
}

/** Whether the alarm's row-writing work (deletions, purges, demotions) may still run today. */
export function maintenanceAllowed(store: Store, now: number): boolean {
  return store.usage(utcDay(now)).rows_written < MAINTENANCE_ROW_LIMIT;
}

/**
 * One purge step: at most PURGE_BATCH rows of the deleted pages, the oldest deletions first: their documents (the R2
 * objects deleted before the rows, so a failure leaves rows to try again; a text retention moved to the archive alone
 * has none), then their visits, then the purges row of each page nothing is left of. Answers whether purges remain.
 * The caller checks maintenanceAllowed first.
 */
export async function purgeStep(store: Store, bucket: R2Bucket, transact: <T>(fn: () => T) => T): Promise<boolean> {
  const purges = store.all<{ page_rowid: number }>(
    `SELECT page_rowid FROM purges ORDER BY started_ms, page_rowid LIMIT ?`,
    PURGE_BATCH,
  );
  if (purges.length === 0) return false;
  const pages = JSON.stringify(purges.map((purge) => purge.page_rowid));
  const documents = store.all<
    Pick<DocumentRow, 'id' | 'blob_path' | 'stored_bytes' | 'archived_ms' | 'screenshot_path' | 'screenshot_bytes'>
  >(
    `SELECT id, blob_path, stored_bytes, archived_ms, screenshot_path, screenshot_bytes FROM documents
     WHERE page_rowid IN (SELECT value FROM json_each(?)) LIMIT ?`,
    pages,
    PURGE_BATCH,
  );
  const inR2 = documents.filter((row) => row.archived_ms === null);
  if (inR2.length > 0)
    await deleteBlobs(
      bucket,
      inR2.flatMap((row) => [row.blob_path, ...(row.screenshot_path === '' ? [] : [row.screenshot_path])]),
    );
  transact(() => {
    for (const row of documents) store.run(`DELETE FROM documents WHERE id = ?`, row.id);
    store.addCounter('blob_bytes', -inR2.reduce((sum, row) => sum + row.stored_bytes + row.screenshot_bytes, 0));
    const room = PURGE_BATCH - documents.length;
    if (room > 0)
      store.run(
        `DELETE FROM visits WHERE rowid IN
         (SELECT rowid FROM visits WHERE page_rowid IN (SELECT value FROM json_each(?)) LIMIT ?)`,
        pages,
        room,
      );
    store.run(
      `DELETE FROM purges WHERE page_rowid IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.page_rowid = purges.page_rowid)
       AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.page_rowid = purges.page_rowid)`,
      pages,
    );
  });
  return store.one(`SELECT 1 AS x FROM purges LIMIT 1`) !== undefined;
}

/**
 * One step of the index budget: up to DEMOTE_BATCH pages with the oldest indexed texts keep only their title and URL
 * in the index, and oldest_indexed_text_ms records where the text index now starts. Answers whether the index is still
 * over its budget. The caller checks maintenanceAllowed first.
 */
export function demoteStep(store: Store, now: number): boolean {
  if (!indexOverBudget(store)) return false;
  const pages = store.all<{ rowid: number; title: string; url: string; text_indexed: number }>(
    `SELECT rowid, title, url, text_indexed FROM pages WHERE text_indexed > 0 ORDER BY latest_capture_ms LIMIT ?`,
    DEMOTE_BATCH,
  );
  let indexed = store.counter('indexed_text_bytes');
  const largeDatabase = store.databaseSize > STORAGE_HIGH_MIB * MIB;
  for (const page of pages) {
    // Too much text: stop once the budget holds. A large database: the whole batch (the tables take the room).
    if (indexed <= INDEXED_TEXT_BUDGET_BYTES && !largeDatabase) break;
    writeIndexRow(store, page.rowid, page, '', true);
    store.run(`UPDATE pages SET text_indexed = 0 WHERE rowid = ?`, page.rowid);
    indexed -= page.text_indexed;
  }
  store.addCounter('indexed_text_bytes', indexed - store.counter('indexed_text_bytes'));
  if (pages.length > 0) markOldestIndexed(store, now);
  return pages.length > 0 && indexOverBudget(store);
}

/** A text retention may move out of Cloudflare, with what its step needs. */
interface Expired extends Record<string, SqlStorageValue> {
  id: string;
  blob_path: string;
  stored_bytes: number;
  page_rowid: number;
  screenshot_path: string;
  screenshot_bytes: number;
}

/**
 * The texts captured before `cutoff` that retention may move out of Cloudflare, oldest first, at most `limit`, among
 * the RETENTION_SCAN oldest texts R2 still holds: each of a live page, its blob written to the connection's target
 * with Dropbox's content hash, the day file of its commit written since its last change, and its seq within
 * state.json's. Reads only.
 */
export function expiredTexts(
  store: Store,
  cutoff: number,
  archive: { readonly target: string; readonly syncedSeq: number },
  limit: number,
): Expired[] {
  return store.all<Expired>(
    `SELECT d.id AS id, d.blob_path AS blob_path, d.stored_bytes AS stored_bytes, d.page_rowid AS page_rowid, d.screenshot_path AS screenshot_path, d.screenshot_bytes AS screenshot_bytes
     FROM (SELECT id, seq, seq_ms, page_rowid, blob_path, stored_bytes, screenshot_path, screenshot_bytes, capture_ms FROM documents
           WHERE archived_ms IS NULL AND capture_ms < ? ORDER BY capture_ms LIMIT ?) d
     JOIN pages p ON p.rowid = d.page_rowid
     JOIN archive_blobs b ON b.path = d.blob_path AND b.target = ? AND b.content_hash <> ''
     JOIN archive_days a ON a.day = strftime('%Y-%m-%d', d.seq_ms / 1000, 'unixepoch') AND a.dirty = 0 AND a.content_hash IS NOT NULL
     WHERE d.seq <= ? AND (d.screenshot_path = '' OR EXISTS (SELECT 1 FROM archive_blobs image WHERE image.path = d.screenshot_path AND image.target = ? AND image.content_hash <> ''))
     ORDER BY d.capture_ms LIMIT ?`,
    cutoff,
    RETENTION_SCAN,
    archive.target,
    archive.syncedSeq,
    archive.target,
    limit,
  );
}

/** Removes confirmed hot files in one bounded batch; metadata, latest text digest and FTS stay unchanged. */
export async function retentionStep(
  store: Store,
  bucket: R2Bucket,
  transact: <T>(fn: () => T) => T,
  now: number,
): Promise<boolean> {
  const days = readRetention(store);
  if (days === null) return false;
  const archive = archiveConfirmations(store);
  if (archive === null) return false;
  const texts = expiredTexts(store, now - days * DAY, archive, RETENTION_BATCH);
  if (texts.length === 0) return false;
  // R2 first: a failure leaves every row as it was, to try again; an object deleted before a crash is gone already.
  await deleteBlobs(
    bucket,
    texts.flatMap((row) => [row.blob_path, ...(row.screenshot_path === '' ? [] : [row.screenshot_path])]),
  );
  transact(() => {
    for (const row of texts) store.run(`UPDATE documents SET archived_ms = ? WHERE id = ?`, now, row.id);
    store.addCounters({
      archived_count: texts.length,
      blob_bytes: -texts.reduce((sum, row) => sum + row.stored_bytes + row.screenshot_bytes, 0),
    });
  });
  return texts.length === RETENTION_BATCH;
}

/** The next daily run: ALARM_HOUR_UTC today when it is still ahead, else tomorrow. */
export function nextDailyRun(now: number): number {
  const today = Math.floor(now / DAY) * DAY + ALARM_HOUR_UTC * HOUR;
  return today > now ? today : today + DAY;
}
