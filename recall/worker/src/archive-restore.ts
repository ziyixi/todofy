/**
 * The way back from the archive (../../docs/design.md §7.3, contracts/recall-archive-v1): a new recall connected to the
 * folder its lost predecessor wrote takes the predecessor's feed over and reads the records back, then goes on writing
 * the same archive. Earlier records keep their IDs and sequence numbers.
 *
 * Whose archive. state.json names the feed. A folder of another feed is taken over only when that feed ended before this
 * store got its first upload (`predecessor`): it is what this recall lost. Any other feed is somebody else's archive,
 * and the pass goes on refusing the folder.
 *
 * The steps, each one alarm pass of at most RESTORE_STEP_CALLS files and RESTORE_STEP_MS, one at a time with uploads,
 * which go on all the while:
 *
 * - `beginRestore`: this store becomes the feed. What it recorded meanwhile is numbered above everything the archive
 *   may hold, with RESTORE_SEQ_GAP between, so that no seq the predecessor handed out is ever used again.
 * - `days`: the day files from today back to ARCHIVE_FIRST_DAY, each asked for by its date (the owner's Dropbox app may
 *   read files but not list them) and applied whole in one transaction. The newest line of a record is met first and
 *   wins; a line below a tombstone of its page is left out. A record's row renders the line it came from again.
 * - `texts`: the latest text of each page, the newest pages first, for the full-text index, until the index is full.
 *   Every text and picture stays in the archive alone, as after the retention window, and is read there when opened.
 *
 * The rows are not charged to the daily budgets: they bound a day's recording, and the restore happens once. A line or
 * file that does not read is counted (`unread`) and never stops the rest. Logs hold counts only.
 */
import {
  ArchiveStateSchema,
  Change_Kind,
  ChangeSchema,
  type Blob,
  type Change,
  type Document,
  type Visit,
} from '@ziyixi/proto/recall/archive/v1/archive_pb';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { readCapped } from '@ziyixi/proto/read-capped';
import { fromWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { DOCUMENT_MAX_BYTES } from '../../shared/url.ts';
import { ARCHIVE_KEEPER, dayPath } from './archive.ts';
import { blobKey, documentIdOfPath, sha256Hex } from './blobs.ts';
import { contentHash } from './dropbox.ts';
import { ARCHIVE_VERSION } from './feed.ts';
import { indexedPart, indexOverBudget, markOldestIndexed, writeIndexRow } from './fts.ts';
import { applyVisit, latestTextMs, pageOfCapture, type Apply } from './ingest.ts';
import {
  ARCHIVE_FIRST_DAY,
  DAY,
  DRILL_FILE_MAX_BYTES,
  RESTORE_SEQ_GAP,
  RESTORE_STEP_CALLS,
  RESTORE_STEP_MS,
  RESTORE_TEXTS_AT_ONCE,
} from './limits.ts';
import { addDelta, utcDay, type CounterDeltas, type PageRow, type Store } from './store.ts';

const RESTORE_KEY = 'archive_restore';
/** An archive_blobs receipt of a restored record: the line that names the blob says it is there; nobody read it yet. */
export const NAMED_BY_LINE = 'named_by_line';

export interface Restore {
  readonly phase: 'days' | 'texts' | 'done';
  /** The connection whose folder is read. */
  readonly target: string;
  /** `days`: the next day whose file is asked for. */
  readonly day: string;
  /** `texts`: the rowid of the last page looked at. */
  readonly page: number;
  /** The highest seq a line of the archive may have. */
  readonly ceiling: number;
  readonly records: number;
  readonly texts: number;
  /** Lines and texts that did not read. */
  readonly unread: number;
}

/** What a step reads with: the store and the archive's folder. */
export interface Reading {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly now: number;
  /** A file of the archive, or null when there is none. */
  readonly read: (path: string, maxBytes: number) => Promise<Uint8Array | null>;
}

export function readRestore(store: Store): Restore | null {
  const value = store.getMeta(RESTORE_KEY);
  return value === null ? null : (JSON.parse(value) as Restore);
}

function saveRestore(store: Store, restore: Restore): void {
  store.setMeta(RESTORE_KEY, JSON.stringify(restore));
}

/** The restore that is not over yet, or null. */
export function unfinishedRestore(store: Store): Restore | null {
  const restore = readRestore(store);
  return restore === null || restore.phase === 'done' ? null : restore;
}

// ---- taking the feed over ----------------------------------------------------------------------------------------------

export interface Predecessor {
  readonly feedId: string;
  readonly syncedSeq: number;
}

/** The feed of a folder's state.json, when it ended before this store got its first upload; null for any other. */
export function predecessor(store: Store, stateJson: Uint8Array, now: number): Predecessor | null {
  try {
    const state = fromWire(ArchiveStateSchema, JSON.parse(new TextDecoder().decode(stateJson))).message;
    const own = store.headSeq();
    const first = store.one<{ ms: number | null }>(`SELECT min(first_seen_ms) AS ms FROM devices`)?.ms ?? Infinity;
    // Only a Dropbox keeper can supply this archive. Reserve room for local rows within the wire int32 range.
    return state.version === ARCHIVE_VERSION &&
      state.consumer === ARCHIVE_KEEPER &&
      state.updateTime !== undefined &&
      timestampMs(state.updateTime) <= now &&
      timestampMs(state.updateTime) < first &&
      Math.max(state.syncedSeq, own) + RESTORE_SEQ_GAP + own < 2_147_483_647
      ? { feedId: state.feedId, syncedSeq: state.syncedSeq }
      : null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof WireJsonError) return null;
    throw error;
  }
}

/** Makes this store the feed `from` (inside the caller's transaction); its own records follow above the archive's. */
export function beginRestore(
  store: Store,
  from: Predecessor,
  { target, now }: { readonly target: string; readonly now: number },
): void {
  store.unmetered(() => {
    const own = store.headSeq();
    const ceiling = Math.max(from.syncedSeq, own) + RESTORE_SEQ_GAP;
    for (const table of ['visits', 'documents', 'tombstones']) store.run(`UPDATE ${table} SET seq = seq + ?`, ceiling);
    store.setMeta('feed_id', from.feedId);
    store.setMeta('seq', String(ceiling + own));
    // The days of its own records are found again, by their new seqs, once every older line is back.
    store.setMeta('archive_scan_seq', String(ceiling));
    store.run(`DELETE FROM archive_days`);
    // A consumer's position was one in the feed that ends here.
    store.run(`DELETE FROM consumers`);
    saveRestore(store, {
      phase: 'days',
      target,
      day: utcDay(now),
      page: 0,
      ceiling,
      records: 0,
      texts: 0,
      unread: 0,
    });
  });
}

// ---- the day files -----------------------------------------------------------------------------------------------------

/** A line's change, or null when it is none this build reads. */
function readChange(line: string): Change | null {
  try {
    return fromWire(ChangeSchema, JSON.parse(line)).message;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof WireJsonError) return null;
    throw error;
  }
}

/** A day's lines being applied: the day, the restore, and what they add up to. */
interface DayLines {
  readonly store: Store;
  readonly restore: Restore;
  readonly now: number;
  readonly totals: CounterDeltas;
  readonly devices: Map<string, { readonly label: string; first: number; last: number }>;
}

const uuidOf = (id: string): string => id.slice(id.indexOf('/') + 1);

/** A commit time on the day: the line says when the record was made in the browser, its file on which day it came. */
function commitMs(day: string, ms: number): number {
  const start = Date.parse(`${day}T00:00:00Z`);
  return Math.min(Math.max(ms, start), start + DAY - 1);
}

/** Whether a row holds the line's record or its seq already: a newer line, a later upload, or two lines of one seq. */
function taken(store: Store, table: 'visits' | 'documents' | 'tombstones', change: Change): boolean {
  return (
    store.one(`SELECT 1 AS x FROM ${table} WHERE id = ? OR seq = ? LIMIT 1`, uuidOf(change.id), change.seq) !==
    undefined
  );
}

/** Whether the owner deleted the change's page after it. */
function deletedLater(store: Store, change: Change): boolean {
  const last = store.one<{ seq: number | null }>(
    `SELECT max(seq) AS seq FROM tombstones WHERE page_id = ?`,
    change.pageId ?? '',
  );
  return (last?.seq ?? 0) > change.seq;
}

function sawDevice({ devices }: DayLines, id: string, label: string, ms: number): void {
  const seen = devices.get(id);
  if (seen === undefined) devices.set(id, { label, first: ms, last: ms });
  else {
    seen.first = Math.min(seen.first, ms);
    seen.last = Math.max(seen.last, ms);
  }
}

const msOf = (time: Timestamp | undefined): number => (time === undefined ? 0 : timestampMs(time));

function addTombstone({ store, restore }: DayLines, change: Change): boolean {
  const page = /^pages\/([0-9a-f]{32})$/.exec(change.tombstone?.target ?? '')?.[1];
  if (page === undefined) return false;
  if (!taken(store, 'tombstones', change))
    store.insert('tombstones', {
      id: uuidOf(change.id),
      seq: change.seq,
      seq_ms: commitMs(restore.day, msOf(change.eventTime)),
      page_id: page,
    });
  return true;
}

function addVisit(lines: DayLines, change: Change, visit: Visit): void {
  const { store, restore, totals } = lines;
  const startMs = msOf(visit.startTime);
  const endMs = msOf(visit.endTime);
  sawDevice(lines, visit.deviceId, visit.deviceLabel, endMs);
  if (taken(store, 'visits', change) || deletedLater(store, change)) return;
  const apply: Apply = {
    store,
    totals,
    nextSeq: () => change.seq,
    now: commitMs(restore.day, endMs),
    device: { id: visit.deviceId, label: visit.deviceLabel },
  };
  applyVisit(apply, {
    kind: 'visit',
    level: 'record',
    id: uuidOf(change.id),
    // Below every revision an extension sends: the browser may still be on the page.
    revision: 0,
    pageId: change.pageId ?? '',
    url: visit.url,
    urlTruncated: visit.urlTruncated,
    title: visit.title,
    site: visit.site,
    spans: visit.focusSpans.map((span) => [msOf(span.startTime), msOf(span.endTime)]),
    startMs,
    endMs,
    focusSeconds: visit.focusSeconds,
    // Its place among the deletions is its seq, compared above.
    serverStartMs: Infinity,
  });
}

/** What a captured page's row takes from a document that may be older than what the page has. */
function pageChanges(
  store: Store,
  page: PageRow,
  id: string,
  document: Document,
): Record<string, string | number | null> {
  const captureMs = msOf(document.captureTime);
  return {
    document_count: page.document_count + 1,
    ...(page.latest_capture_ms === null || captureMs > page.latest_capture_ms
      ? { latest_document: id, latest_capture_ms: captureMs }
      : {}),
    // The digest stays unknown until the text is read for the index.
    ...(document.textBytes > 0 && captureMs > latestTextMs(store, page)
      ? { latest_text_document: id, latest_text_sha256: null }
      : {}),
  };
}

function addDocument(lines: DayLines, change: Change, document: Document, text: Blob): void {
  const { store, restore, totals, now } = lines;
  const captureMs = msOf(document.captureTime);
  sawDevice(lines, document.deviceId, document.deviceLabel, captureMs);
  if (taken(store, 'documents', change) || deletedLater(store, change)) return;
  const id = uuidOf(change.id);
  const image = change.blobs.find(({ role }) => role === 'screenshot');
  const { url, urlTruncated, title, site } = document;
  const page = pageOfCapture(store, totals, { pageId: change.pageId ?? '', url, urlTruncated, title, site, captureMs });
  store.insert('documents', {
    id,
    seq: change.seq,
    seq_ms: commitMs(restore.day, captureMs),
    page_rowid: page.rowid,
    visit: uuidOf(document.visit),
    device_id: document.deviceId,
    device_label: document.deviceLabel,
    capture_ms: captureMs,
    url,
    url_truncated: urlTruncated ? 1 : 0,
    title,
    description: document.description,
    blob_path: text.path,
    sha256: text.sha256,
    stored_bytes: text.sizeBytes,
    text_bytes: document.textBytes,
    text_sha256: '',
    truncated: document.textTruncated ? 1 : 0,
    archived_ms: now,
    screenshot_path: image?.path ?? '',
    screenshot_sha256: image?.sha256 ?? '',
    screenshot_bytes: image?.sizeBytes ?? 0,
    screenshot_width: document.screenshotWidth,
    screenshot_height: document.screenshotHeight,
  });
  for (const blob of image === undefined ? [text] : [text, image])
    store.run(
      `INSERT INTO archive_blobs (path, target, content_hash) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET target = excluded.target, content_hash = excluded.content_hash`,
      blob.path,
      restore.target,
      NAMED_BY_LINE,
    );
  store.update('pages', 'rowid', page.rowid, pageChanges(store, page, id, document));
  addDelta(totals, 'document_count', 1);
  addDelta(totals, 'archived_count', 1);
}

/** Applies one change of the day's file; false when it is none this build knows. */
function applyChange(lines: DayLines, change: Change): boolean {
  if (change.seq > lines.restore.ceiling) return false;
  const text = change.blobs.find(({ role }) => role === 'text');
  if (change.kind === Change_Kind.TOMBSTONE) return addTombstone(lines, change);
  if (!change.pageId) return false;
  if (change.kind === Change_Kind.VISIT && change.visit !== undefined) addVisit(lines, change, change.visit);
  else if (change.kind === Change_Kind.DOCUMENT && change.document !== undefined && text !== undefined) {
    if (change.blobs.some((blob) => documentIdOfPath(blob.path) !== uuidOf(change.id))) return false;
    addDocument(lines, change, change.document, text);
  } else return false;
  return true;
}

function saveDevices({ store, devices }: DayLines): void {
  for (const [id, { label, first, last }] of devices)
    store.run(
      `INSERT INTO devices (id, label, extension_version, first_seen_ms, last_seen_ms) VALUES (?, ?, '', ?, ?)
       ON CONFLICT (id) DO UPDATE SET first_seen_ms = min(first_seen_ms, excluded.first_seen_ms)`,
      id,
      label,
      first,
      last,
    );
}

/** Applies a day's file (inside the caller's transaction): how many changes it held, and how many did not read. */
function applyDay(
  { store, now }: Reading,
  restore: Restore,
  file: { readonly text: string; readonly hash: string },
): { readonly records: number; readonly unread: number } {
  const read = file.text
    .split('\n')
    .filter((line) => line !== '')
    .map(readChange);
  // Newest first. A tombstone suppresses only older records of the same page.
  const changes = read.filter((change) => change !== null).sort((a, b) => b.seq - a.seq);
  const lines: DayLines = { store, restore, now, totals: {}, devices: new Map() };
  const applied = changes.filter((change) => applyChange(lines, change));
  store.addCounters(lines.totals);
  saveDevices(lines);
  if (applied.length > 0) {
    const seqs = applied.map(({ seq }) => seq);
    store.insert('archive_days', {
      day: restore.day,
      min_seq: seqs.reduce((a, b) => Math.min(a, b)),
      max_seq: seqs.reduce((a, b) => Math.max(a, b)),
      dirty: 0,
      content_hash: file.hash,
    });
  }
  return { records: applied.length, unread: read.length - applied.length };
}

/** One step of the day files; the last one goes on to the texts. */
export async function restoreDays(reading: Reading, from: Restore): Promise<void> {
  const { store, transact, read } = reading;
  let restore = from;
  const deadline = Date.now() + RESTORE_STEP_MS;
  for (let calls = 0; restore.phase === 'days' && calls < RESTORE_STEP_CALLS && Date.now() < deadline; calls++) {
    const bytes = await read(dayPath(restore.day), DRILL_FILE_MAX_BYTES);
    const file = bytes === null ? null : { text: new TextDecoder().decode(bytes), hash: await contentHash(bytes) };
    restore = transact(() =>
      store.unmetered(() => {
        const { records, unread } = file === null ? { records: 0, unread: 0 } : applyDay(reading, restore, file);
        if (unread > 0) store.pushError('archive_unread');
        const next: Restore = {
          ...restore,
          phase: restore.day <= ARCHIVE_FIRST_DAY ? 'texts' : 'days',
          day: utcDay(Date.parse(restore.day) - DAY),
          records: restore.records + records,
          unread: restore.unread + unread,
        };
        saveRestore(store, next);
        return next;
      }),
    );
  }
  say(restore);
}

// ---- the texts of the index -----------------------------------------------------------------------------------------------

interface LatestText extends Record<string, SqlStorageValue> {
  page: number;
  document: string;
  blob_path: string;
  sha256: string;
  stored_bytes: number;
  text_bytes: number;
}

/** A text read from the archive: its words, its digest and the content hash of its file; null when it does not read. */
async function readLatest(
  read: Reading['read'],
  row: LatestText,
): Promise<{ readonly text: string; readonly sha256: string; readonly hash: string } | null> {
  const bytes = await read(blobKey(row.blob_path), DOCUMENT_MAX_BYTES * 2);
  if (bytes?.length !== row.stored_bytes || (await sha256Hex(bytes)) !== row.sha256) return null;
  const plain = await readCapped(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    DOCUMENT_MAX_BYTES,
  ).catch(() => null);
  if (plain?.byteLength !== row.text_bytes) return null;
  return { text: new TextDecoder().decode(plain), sha256: await sha256Hex(plain), hash: await contentHash(bytes) };
}

/** Indexes a page's latest text (inside the caller's transaction), unless the page changed while it was read. */
function indexText(
  store: Store,
  row: LatestText,
  { text, sha256, hash }: { readonly text: string; readonly sha256: string; readonly hash: string },
): void {
  const page = store.one<PageRow>(
    `SELECT * FROM pages WHERE rowid = ? AND latest_text_document = ? AND latest_text_sha256 IS NULL`,
    row.page,
    row.document,
  );
  if (page === undefined) return;
  const indexed = indexedPart(text);
  writeIndexRow(store, page.rowid, page, indexed.text, true);
  store.update('pages', 'rowid', page.rowid, { latest_text_sha256: sha256, text_indexed: indexed.bytes });
  store.update('documents', 'id', row.document, { text_sha256: sha256 });
  store.update('archive_blobs', 'path', row.blob_path, { content_hash: hash });
  store.addCounter('indexed_text_bytes', indexed.bytes - page.text_indexed);
}

/** One step of the texts. */
export async function restoreTexts({ store, transact, now, read }: Reading, from: Restore): Promise<void> {
  let restore = from;
  const deadline = Date.now() + RESTORE_STEP_MS;
  for (let calls = 0; calls < RESTORE_STEP_CALLS && Date.now() < deadline; calls += RESTORE_TEXTS_AT_ONCE) {
    // Pages were made from the newest day back, so the rowid's order is the newest first.
    const rows = indexOverBudget(store)
      ? []
      : store.unmetered(() =>
          store.all<LatestText>(
            `SELECT p.rowid AS page, d.id AS document, d.blob_path, d.sha256, d.stored_bytes, d.text_bytes
             FROM pages p JOIN documents d ON d.id = p.latest_text_document
             WHERE p.rowid > ? AND p.latest_text_sha256 IS NULL ORDER BY p.rowid LIMIT ?`,
            restore.page,
            RESTORE_TEXTS_AT_ONCE,
          ),
        );
    const found = await Promise.all(rows.map(async (row) => ({ row, latest: await readLatest(read, row) })));
    const unread = found.filter(({ latest }) => latest === null).length;
    restore = transact(() =>
      store.unmetered(() => {
        for (const { row, latest } of found) if (latest !== null) indexText(store, row, latest);
        if (unread > 0) store.pushError('archive_unread');
        const next: Restore = {
          ...restore,
          phase: rows.length === 0 ? 'done' : 'texts',
          page: rows.at(-1)?.page ?? restore.page,
          texts: restore.texts + rows.length - unread,
          unread: restore.unread + unread,
        };
        if (next.phase === 'texts' || indexOverBudget(store)) markOldestIndexed(store, now);
        else store.deleteMeta('oldest_indexed_text_ms');
        saveRestore(store, next);
        return next;
      }),
    );
    if (restore.phase === 'done') break;
  }
  say(restore);
}

function say({ phase, records, texts, unread }: Restore): void {
  console.log(JSON.stringify({ event: 'archive_restore', phase, records, texts, unread }));
}
