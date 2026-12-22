import { startAt } from './r2.ts';

/**
 * The deletion journal: what a restore must delete again. Every deletion of a message's raw file or of its whole content
 * writes one small object (backup-artifacts.ts recordDeletion) into BACKUP_STORE, apart from D1, so that it survives
 * losing D1 or rolling it back. Each snapshot holds the journal as it was cut; a restore also applies the newest one.
 *
 * A snapshot's database already marks what was deleted before its cut, so the entries a snapshot needs are those a D1
 * rollback (Time Travel reaches back 30 days) or a restore of the copy the monthly drill proved could have undone: older
 * ones only make every later snapshot longer. After a snapshot completes, its runner moves the entries it read that are older than JOURNAL_DAYS into the archive, many to
 * one object, before it deletes them from the journal. No entry is ever dropped: a restore reads the journal and then
 * the archive (backup-artifacts.ts), so a snapshot of any age, a downloaded one too, still gets every deletion.
 */
const JOURNAL = 'deletion-journal/';
const ARCHIVE = 'deletion-archive/';
const DAY = 86_400_000;
export const JOURNAL_DAYS = 60;
/** Entries moved in one step: R2 deletes at most 1,000 keys a call. */
export const ARCHIVE_BATCH = 1000;
/** Entries one page reads by themselves: those recorded before their time was also written as metadata, which a listing
 * answers. */
export const JOURNAL_READS = 20;
const LIST_LIMIT = 1000;
const ENTRY_KEY = /^deletion-journal\/([^/]+)\/([^/]+)\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** One entry: a message's raw file or whole content, deleted at a time. */
export type Deletion = { id: string; scope: string; deleted_at: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const keyOf = ({ id, scope }: Deletion): string => `${JOURNAL}${id}/${scope}.json`;
function invalid(): never {
  throw new Error('native_backup_deletion_journal_invalid');
}
/** An entry whose fields are well formed and match the key it is stored under; null otherwise. */
function deletionOf(value: unknown, key: string): Deletion | null {
  if (!isObject(value)) return null;
  const { id, scope, deleted_at } = value;
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    (scope !== 'raw' && scope !== 'content') ||
    typeof deleted_at !== 'string' ||
    !Number.isFinite(Date.parse(deleted_at))
  )
    return null;
  const entry = { id, scope, deleted_at };
  return keyOf(entry) === key ? entry : null;
}
/** The entry a listing already answers; null for one recorded without metadata. */
function listed(object: R2Object): Deletion | null {
  const deletedAt = object.customMetadata?.deleted_at;
  if (deletedAt === undefined) return null;
  const [, id, scope] = ENTRY_KEY.exec(object.key) ?? [];
  return deletionOf({ id, scope, deleted_at: deletedAt }, object.key) ?? invalid();
}
async function read(store: R2Bucket, key: string): Promise<Deletion> {
  const value = await store.get(key);
  if (!value || value.size > 4096) return invalid();
  return deletionOf(await value.json(), key) ?? invalid();
}

/** The entries after `last` in key order, as many as one listing answers and at most JOURNAL_READS reads allow;
 * `short` asks for a page of that many, after one that needed reads. */
export async function journalPage(
  store: R2Bucket,
  last: Deletion | undefined,
  short: boolean,
): Promise<{ items: Deletion[]; reads: number; done: boolean }> {
  const page = await store.list({
    prefix: JOURNAL,
    limit: short ? JOURNAL_READS : LIST_LIMIT,
    include: ['customMetadata'],
    ...(last === undefined ? {} : { startAfter: keyOf(last) }),
  });
  const items: Deletion[] = [];
  let reads = 0;
  for (const object of page.objects) {
    let item = listed(object);
    if (item === null) {
      if (reads === JOURNAL_READS) return { items, reads, done: false };
      reads++;
      item = await read(store, object.key);
    }
    items.push(item);
  }
  return { items, reads, done: !page.truncated };
}

/** The entries a snapshot of the UTC day `date` no longer needs in the journal. */
export function oldDeletions(entries: readonly Deletion[], date: string): Deletion[] {
  const before = Date.parse(date) - JOURNAL_DAYS * DAY;
  return entries.filter((entry) => Date.parse(entry.deleted_at) < before);
}
/** Moves entries (at most ARCHIVE_BATCH) from the journal into the archive object `name`. A repeated call writes the
 * same object, and an entry left in both places is only applied once by a restore. */
export async function archiveDeletions(store: R2Bucket, name: string, items: readonly Deletion[]): Promise<void> {
  if (items.length === 0) return;
  await store.put(`${ARCHIVE}${name}.json`, JSON.stringify({ version: 1, items }), {
    httpMetadata: { contentType: 'application/json' },
  });
  await store.delete(items.map(keyOf));
}
/** One archive object's entries, and the cursor of the next one (null after the last). */
export async function archivePage(
  store: R2Bucket,
  cursor: string,
): Promise<{ items: unknown[]; cursor: string | null }> {
  const page = await store.list({ prefix: ARCHIVE, limit: 1, ...startAt(cursor) });
  const items: unknown[] = [];
  for (const object of page.objects) {
    const value: unknown = await (await store.get(object.key))?.json();
    if (!isObject(value) || !Array.isArray(value.items)) return invalid();
    items.push(...(value.items as unknown[]));
  }
  return { items, cursor: page.truncated ? page.cursor : null };
}
/** Whether the archive holds anything. */
export async function hasArchive(store: R2Bucket): Promise<boolean> {
  return (await store.list({ prefix: ARCHIVE, limit: 1 })).objects.length > 0;
}
