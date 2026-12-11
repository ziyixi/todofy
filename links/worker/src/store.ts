/**
 * The owner API's D1 reads and writes (../../docs/design.md §5-§6). D1 has no interactive transactions, so each
 * write is one batch (a transaction) built from what the request read before: every UPDATE is conditional on the
 * etag it read (AIP-154), every derived row (the revision, the request log) is inserted only where the link now has
 * the new etag, and a lost race reads again and answers what it finds. Every write batch first purges what is due:
 * deleted links past their purge_time with their revisions, and request IDs older than a day (no cron).
 *
 * The redirect path reads through resolve.ts, never here: it is one primary-key read and writes nothing.
 * Times are epoch milliseconds, passed in by the caller (tests pass their own clock).
 */
import {
  LINK_COLUMNS,
  CONTENT_COLUMNS,
  sameContent,
  type LinkContent,
  type LinkRow,
  type RevisionRow,
} from './model.ts';
import { LINKS_MAX, PURGE_AFTER_MS, REQUEST_ID_TTL_MS, REVISIONS_KEPT } from './limits.ts';

/** Why a mutation did not apply; `current` is the link's state when the caller should see it. */
export interface Failure {
  readonly reason:
    | 'NOT_FOUND'
    | 'LINK_EXISTS'
    | 'LINK_DELETED'
    | 'NOT_DELETED'
    | 'ETAG_MISMATCH'
    | 'LINKS_FULL'
    | 'REVISION_NOT_FOUND'
    | 'REQUEST_ID_REUSED';
  readonly current?: LinkRow;
}

/** A mutation's result: applied, refused, or the stored first response of its request_id (AIP-155). */
export type Outcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly failure: Failure }
  | { readonly kind: 'replay'; readonly response: string };

/**
 * What a request ID is logged under besides its response: the rpc and the resource it named. A repeat of the ID is
 * answered with the logged response only when both match; otherwise it is REQUEST_ID_REUSED and applies nothing.
 */
interface Operation {
  readonly method: 'CreateLink' | 'UpdateLink' | 'RollbackLink' | 'DeleteLink' | 'UndeleteLink' | 'ImportLinks';
  /** links/<key>, or '' for ImportLinks. */
  readonly name: string;
}

const onLink = (method: Operation['method'], key: string): Operation => ({ method, name: `links/${key}` });
const IMPORT: Operation = { method: 'ImportLinks', name: '' };

/** A request_log row as a replay reads it. */
interface Logged {
  readonly response: string;
  readonly method: string;
  readonly name: string;
}

/** The answer to a request whose ID is logged: the first response, or REQUEST_ID_REUSED for another request. */
function replayOf(logged: Logged, op: Operation): Outcome<never> {
  return logged.method === op.method && logged.name === op.name
    ? { kind: 'replay', response: logged.response }
    : { kind: 'failed', failure: { reason: 'REQUEST_ID_REUSED' } };
}

/** What every mutation needs besides its input. */
export interface WriteContext {
  readonly db: D1Database;
  readonly now: number;
  /** The request's AIP-155 ID, or '' (nothing is logged or deduplicated). */
  readonly requestId: string;
}

const ok = <T>(value: T): Outcome<T> => ({ kind: 'ok', value });
const failed = <T>(reason: Failure['reason'], current?: LinkRow): Outcome<T> => ({
  kind: 'failed',
  failure: current === undefined ? { reason } : { reason, current },
});

/** A fresh opaque etag: 16 random hex digits. */
export function newEtag(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Rows whose purge time has passed are gone, whether or not a write purged them yet. */
function present(row: LinkRow | null, now: number): LinkRow | null {
  return row !== null && (row.purge_time === null || row.purge_time > now) ? row : null;
}

function selectLink(db: D1Database, key: string): D1PreparedStatement {
  return db.prepare(`SELECT ${LINK_COLUMNS} FROM links WHERE key = ?`).bind(key);
}

/** The statements every write batch starts with: what is due for purging (each writes nothing when nothing is). */
function purgeStatements(db: D1Database, now: number): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM link_revisions WHERE key IN (SELECT key FROM links WHERE purge_time <= ?)').bind(now),
    db.prepare('DELETE FROM links WHERE purge_time <= ?').bind(now),
    db.prepare('DELETE FROM request_log WHERE create_time <= ?').bind(now - REQUEST_ID_TTL_MS),
  ];
}
const PURGES = 3;

function selectReplay(ctx: WriteContext): D1PreparedStatement {
  return ctx.db
    .prepare('SELECT response, method, name FROM request_log WHERE request_id = ? AND create_time > ?')
    .bind(ctx.requestId, ctx.now - REQUEST_ID_TTL_MS);
}

/** The request log row of `response`, written only where `key` now carries `etag` (the mutation applied). */
function logStatement(
  ctx: WriteContext,
  op: Operation,
  response: string,
  key: string,
  etag: string,
): D1PreparedStatement {
  return ctx.db
    .prepare(
      'INSERT INTO request_log (request_id, method, name, response, create_time) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM links WHERE key = ? AND etag = ?)',
    )
    .bind(ctx.requestId, op.method, op.name, response, ctx.now, key, etag);
}

/** The revision row of the link's current state, written only where it carries `etag`. */
function revisionStatement(db: D1Database, key: string, etag: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO link_revisions (key, revision, create_time, ${CONTENT_COLUMNS})
       SELECT key, revision, revision_time, ${CONTENT_COLUMNS} FROM links WHERE key = ? AND etag = ?`,
    )
    .bind(key, etag);
}

/**
 * Runs a write batch. When it fails and the request carries an ID that another request logged meanwhile (two
 * deliveries of one request: the request_log key collides), that log row is the answer (replayOf); otherwise the
 * failure propagates (D1 unavailable).
 */
async function writeBatch(
  ctx: WriteContext,
  op: Operation,
  statements: D1PreparedStatement[],
): Promise<D1Result[] | { readonly replayed: Outcome<never> }> {
  try {
    return await ctx.db.batch(statements);
  } catch (error) {
    if (ctx.requestId !== '') {
      const stored = await selectReplay(ctx).first<Logged>();
      if (stored !== null) return { replayed: replayOf(stored, op) };
    }
    throw error;
  }
}

function changes(result: D1Result | undefined): number {
  return result?.meta.changes ?? 0;
}

/**
 * Reads the request's log row (when it has an ID) and the link `key` in one round trip: `replayed` is the answer
 * when the ID is logged already (replayOf).
 */
async function readForWrite(
  ctx: WriteContext,
  op: Operation,
  key: string,
  extra: D1PreparedStatement[] = [],
): Promise<{ replayed: Outcome<never> | null; row: LinkRow | null; extra: D1Result[] }> {
  const statements = [...(ctx.requestId === '' ? [] : [selectReplay(ctx)]), selectLink(ctx.db, key), ...extra];
  const results = await ctx.db.batch(statements);
  const offset = ctx.requestId === '' ? 0 : 1;
  const logged = ctx.requestId === '' ? undefined : (results[0]?.results[0] as Logged | undefined);
  const row = (results[offset]?.results[0] as LinkRow | undefined) ?? null;
  return {
    replayed: logged === undefined ? null : replayOf(logged, op),
    row: present(row, ctx.now),
    extra: results.slice(offset + 1),
  };
}

/** Why a mutation cannot apply to the link in its current state, or null when it can. */
type Refusal = (row: LinkRow) => Failure['reason'] | null;

/** UpdateLink and RollbackLink change live links only. */
const liveOnly: Refusal = (row) => (row.delete_time === null ? null : 'LINK_DELETED');

/**
 * DeleteLink of a deleted link is NOT_FOUND, UndeleteLink of a live one ALREADY_EXISTS (NOT_DELETED), as AIP-164
 * says; each with the link as a detail.
 */
const toggles =
  (deleted: boolean): Refusal =>
  (row) => {
    if ((row.delete_time !== null) !== deleted) return null;
    return deleted ? 'NOT_FOUND' : 'NOT_DELETED';
  };

/** After a conditional write changed nothing: why, from the link's state now. */
async function lostRace<T>(ctx: WriteContext, key: string, refusal: Refusal): Promise<Outcome<T>> {
  const row = present(await selectLink(ctx.db, key).first<LinkRow>(), ctx.now);
  if (row === null) return failed('NOT_FOUND');
  return failed(refusal(row) ?? 'ETAG_MISMATCH', row);
}

// ---- reads ------------------------------------------------------------------------------------------------------

/** The link `key` (deleted or not), or null when it does not exist or is due for purging. */
export async function getLink(db: D1Database, key: string, now: number): Promise<LinkRow | null> {
  return present(await selectLink(db, key).first<LinkRow>(), now);
}

export interface ListQuery {
  /** Keys after this one (the page token's cursor), or null for the first page. */
  readonly after: string | null;
  /** ASCII-lower-cased literals that must each occur in the key, description, target or tags. */
  readonly literals: readonly string[];
  readonly showDeleted: boolean;
  readonly size: number;
}

/** One page of links in key order, and whether more follow. Purges what is due first (a write only when due). */
export async function listLinks(
  db: D1Database,
  query: ListQuery,
  now: number,
): Promise<{ rows: LinkRow[]; more: boolean }> {
  const conditions = ['key > ?', '(purge_time IS NULL OR purge_time > ?)'];
  const values: unknown[] = [query.after ?? '', now];
  if (!query.showDeleted) conditions.push('delete_time IS NULL');
  for (const literal of query.literals) {
    // Tags one by one (they are stored lower-cased), never the JSON text that holds them: `[` or `","` match no tag.
    conditions.push(
      '(instr(lower(key), ?) > 0 OR instr(lower(description), ?) > 0 OR instr(lower(target), ?) > 0 OR EXISTS (SELECT 1 FROM json_each(links.tags) WHERE instr(json_each.value, ?) > 0))',
    );
    values.push(literal, literal, literal, literal);
  }
  const select = db
    .prepare(`SELECT ${LINK_COLUMNS} FROM links WHERE ${conditions.join(' AND ')} ORDER BY key LIMIT ?`)
    .bind(...values, query.size + 1);
  const results = await db.batch([...purgeStatements(db, now), select]);
  const rows = (results[PURGES]?.results ?? []) as LinkRow[];
  return { rows: rows.slice(0, query.size), more: rows.length > query.size };
}

/** One page of the live (not deleted) links in key order, after the key `after`, and whether more follow. */
export async function exportLinks(
  db: D1Database,
  after: string | null,
  size: number,
): Promise<{ rows: LinkRow[]; more: boolean }> {
  const { results } = await db
    .prepare(`SELECT ${LINK_COLUMNS} FROM links WHERE delete_time IS NULL AND key > ? ORDER BY key LIMIT ?`)
    .bind(after ?? '', size + 1)
    .all<LinkRow>();
  return { rows: results.slice(0, size), more: results.length > size };
}

/** The link and one page of its kept revisions, newest first, below revision `before` (null: from the newest). */
export async function listRevisions(
  db: D1Database,
  key: string,
  before: number | null,
  size: number,
  now: number,
): Promise<{ row: LinkRow | null; revisions: RevisionRow[]; more: boolean }> {
  const [link, revisions] = await db.batch([
    selectLink(db, key),
    db
      .prepare(
        `SELECT key, revision, create_time, ${CONTENT_COLUMNS} FROM link_revisions WHERE key = ? AND revision < ? ORDER BY revision DESC LIMIT ?`,
      )
      .bind(key, before ?? Number.MAX_SAFE_INTEGER, size + 1),
  ]);
  const row = present((link?.results[0] as LinkRow | undefined) ?? null, now);
  const rows = (revisions?.results ?? []) as RevisionRow[];
  return { row, revisions: row === null ? [] : rows.slice(0, size), more: row !== null && rows.length > size };
}

// ---- writes -----------------------------------------------------------------------------------------------------------

/**
 * Creates `key` with `content` as revision 1. LINK_EXISTS when a link that is not due for purging holds the key
 * (deleted or not, AIP-164), LINKS_FULL at LINKS_MAX. `respond` writes the response that a repeat of the request ID
 * gets.
 */
export async function createLink(
  ctx: WriteContext,
  key: string,
  content: LinkContent,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  const count = ctx.db
    .prepare('SELECT COUNT(*) AS n FROM links WHERE purge_time IS NULL OR purge_time > ?')
    .bind(ctx.now);
  const op = onLink('CreateLink', key);
  const read = await readForWrite(ctx, op, key, [count]);
  if (read.replayed !== null) return read.replayed;
  if (read.row !== null) return failed('LINK_EXISTS', read.row);
  if (((read.extra[0]?.results[0] as { n: number } | undefined)?.n ?? 0) >= LINKS_MAX) return failed('LINKS_FULL');
  const { now } = ctx;
  const row: LinkRow = {
    key,
    ...content,
    create_time: now,
    update_time: now,
    delete_time: null,
    purge_time: null,
    revision: 1,
    revision_time: now,
    etag: newEtag(),
  };
  const statements = [
    ...purgeStatements(ctx.db, now),
    ctx.db
      .prepare(
        `INSERT INTO links (${LINK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`,
      )
      .bind(
        row.key,
        row.target,
        row.path_mode,
        row.visibility,
        row.description,
        row.tags,
        row.expire_time,
        row.create_time,
        row.update_time,
        null,
        null,
        1,
        now,
        row.etag,
      ),
    revisionStatement(ctx.db, key, row.etag),
    ...(ctx.requestId === '' ? [] : [logStatement(ctx, op, respond(row), key, row.etag)]),
  ];
  const results = await writeBatch(ctx, op, statements);
  if ('replayed' in results) return results.replayed;
  if (changes(results[PURGES]) === 1) return ok(row);
  const current = present(await selectLink(ctx.db, key).first<LinkRow>(), now);
  if (current === null) throw new Error('the link was neither created nor found');
  return failed('LINK_EXISTS', current);
}

/** Writes `content` as the link's next revision, if the link still carries the etag of `row`. */
async function writeRevision(
  ctx: WriteContext,
  op: Operation,
  row: LinkRow,
  content: LinkContent,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow> | null> {
  const { now, db } = ctx;
  const next: LinkRow = {
    ...row,
    ...content,
    update_time: now,
    revision: row.revision + 1,
    revision_time: now,
    etag: newEtag(),
  };
  const statements = [
    ...purgeStatements(db, now),
    db
      .prepare(
        `UPDATE links SET target = ?, path_mode = ?, visibility = ?, description = ?, tags = ?, expire_time = ?, update_time = ?, revision = ?,
         revision_time = ?, etag = ? WHERE key = ? AND etag = ? AND delete_time IS NULL`,
      )
      .bind(
        next.target,
        next.path_mode,
        next.visibility,
        next.description,
        next.tags,
        next.expire_time,
        now,
        next.revision,
        now,
        next.etag,
        row.key,
        row.etag,
      ),
    revisionStatement(db, row.key, next.etag),
    db
      .prepare('DELETE FROM link_revisions WHERE key = ? AND revision <= ?')
      .bind(row.key, next.revision - REVISIONS_KEPT),
    ...(ctx.requestId === '' ? [] : [logStatement(ctx, op, respond(next), row.key, next.etag)]),
  ];
  const results = await writeBatch(ctx, op, statements);
  if ('replayed' in results) return results.replayed;
  return changes(results[PURGES]) === 1 ? ok(next) : null;
}

/**
 * Replaces the link's content with `merge(current)` as a new revision (UpdateLink). With an `etag`, only if the link
 * still has it (ETAG_MISMATCH otherwise); without one, a concurrent change is merged into once more. Unchanged
 * content writes nothing and answers the link as it is.
 */
export async function updateLink(
  ctx: WriteContext,
  key: string,
  etag: string,
  merge: (row: LinkRow) => LinkContent,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  const op = onLink('UpdateLink', key);
  for (let attempt = 0; ; attempt += 1) {
    const read = await readForWrite(ctx, op, key);
    if (read.replayed !== null) return read.replayed;
    const row = read.row;
    if (row === null) return failed('NOT_FOUND');
    const refused = liveOnly(row);
    if (refused !== null) return failed(refused, row);
    if (etag !== '' && etag !== row.etag) return failed('ETAG_MISMATCH', row);
    const content = merge(row);
    if (sameContent(content, row)) return ok(row);
    const written = await writeRevision(ctx, op, row, content, respond);
    if (written !== null) return written;
    if (etag !== '' || attempt > 0) return lostRace(ctx, key, liveOnly);
  }
}

/**
 * Makes kept revision `revision` the link's content again, as a new revision (RollbackLink). With an `etag`, only if
 * the link still has it (AIP-154): an undo never reverts a change made after the one it undoes.
 */
export async function rollbackLink(
  ctx: WriteContext,
  key: string,
  revision: number,
  etag: string,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  const op = onLink('RollbackLink', key);
  const read = await readForWrite(ctx, op, key, [
    ctx.db
      .prepare(
        `SELECT key, revision, create_time, ${CONTENT_COLUMNS} FROM link_revisions WHERE key = ? AND revision = ?`,
      )
      .bind(key, revision),
  ]);
  if (read.replayed !== null) return read.replayed;
  const row = read.row;
  if (row === null) return failed('NOT_FOUND');
  const refused = liveOnly(row);
  if (refused !== null) return failed(refused, row);
  if (etag !== '' && etag !== row.etag) return failed('ETAG_MISMATCH', row);
  const kept = read.extra[0]?.results[0] as RevisionRow | undefined;
  if (kept === undefined) return failed('REVISION_NOT_FOUND');
  const content: LinkContent = {
    target: kept.target,
    path_mode: kept.path_mode,
    visibility: kept.visibility,
    description: kept.description,
    tags: kept.tags,
    expire_time: kept.expire_time,
  };
  if (sameContent(content, row)) return ok(row);
  return (await writeRevision(ctx, op, row, content, respond)) ?? lostRace(ctx, key, liveOnly);
}

/**
 * Soft-deletes the link (AIP-164): it stops resolving now and is purged PURGE_AFTER_MS later. A link that is deleted
 * already is NOT_FOUND (AIP-164, no allow_missing), with the deleted link as a detail.
 */
export async function deleteLink(
  ctx: WriteContext,
  key: string,
  etag: string,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  return setDeleted(ctx, key, etag, true, respond);
}

/** Restores a deleted link that is not purged yet (AIP-164); a live one is NOT_DELETED (ALREADY_EXISTS). */
export async function undeleteLink(
  ctx: WriteContext,
  key: string,
  etag: string,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  return setDeleted(ctx, key, etag, false, respond);
}

async function setDeleted(
  ctx: WriteContext,
  key: string,
  etag: string,
  deleted: boolean,
  respond: (row: LinkRow) => string,
): Promise<Outcome<LinkRow>> {
  const op = onLink(deleted ? 'DeleteLink' : 'UndeleteLink', key);
  const read = await readForWrite(ctx, op, key);
  if (read.replayed !== null) return read.replayed;
  const row = read.row;
  if (row === null) return failed('NOT_FOUND');
  const refused = toggles(deleted)(row);
  if (refused !== null) return failed(refused, row);
  if (etag !== '' && etag !== row.etag) return failed('ETAG_MISMATCH', row);
  const { now, db } = ctx;
  const next: LinkRow = {
    ...row,
    update_time: now,
    delete_time: deleted ? now : null,
    purge_time: deleted ? now + PURGE_AFTER_MS : null,
    etag: newEtag(),
  };
  const statements = [
    ...purgeStatements(db, now),
    db
      .prepare('UPDATE links SET delete_time = ?, purge_time = ?, update_time = ?, etag = ? WHERE key = ? AND etag = ?')
      .bind(next.delete_time, next.purge_time, now, next.etag, key, row.etag),
    ...(ctx.requestId === '' ? [] : [logStatement(ctx, op, respond(next), key, next.etag)]),
  ];
  const results = await writeBatch(ctx, op, statements);
  if ('replayed' in results) return results.replayed;
  return changes(results[PURGES]) === 1 ? ok(next) : lostRace(ctx, key, toggles(deleted));
}

// ---- import -----------------------------------------------------------------------------------------------------------

/** One valid import line. */
export interface ImportItem {
  readonly line: number;
  readonly key: string;
  readonly content: LinkContent;
}

export type ImportReason = 'LINK_EXISTS' | 'LINK_DELETED' | 'LINKS_FULL';

export interface ImportResult {
  readonly created: number;
  readonly replaced: number;
  readonly problems: readonly { readonly line: number; readonly reason: ImportReason }[];
}

/**
 * Creates the items' links, or replaces live ones with `overwrite`, in one batch: new links as revision 1,
 * replacements as their next revision. A key a deleted link holds is never replaced; creations stop at LINKS_MAX.
 * `respond` writes the response a repeat of the request ID gets.
 *
 * The writes are conditional (a create on the key being free, a replacement on the etag read), so the answer counts
 * what landed: the batch ends by reading which new etags the links carry. When all landed, the answer planned before
 * the batch is the one logged in it; when a concurrent create or edit won a key, that line is reported (LINK_EXISTS,
 * or LINK_DELETED when the link is deleted now) and the recounted answer is logged after the batch.
 */
export async function importLinks(
  ctx: WriteContext,
  items: readonly ImportItem[],
  overwrite: boolean,
  respond: (result: ImportResult) => string,
): Promise<Outcome<ImportResult>> {
  const { db, now } = ctx;
  const keys = JSON.stringify(items.map((item) => item.key));
  const reads = [
    ...(ctx.requestId === '' ? [] : [selectReplay(ctx)]),
    db.prepare(`SELECT ${LINK_COLUMNS} FROM links WHERE key IN (SELECT value FROM json_each(?))`).bind(keys),
    db.prepare('SELECT COUNT(*) AS n FROM links WHERE purge_time IS NULL OR purge_time > ?').bind(now),
  ];
  const results = await db.batch(reads);
  const offset = ctx.requestId === '' ? 0 : 1;
  const logged = ctx.requestId === '' ? undefined : (results[0]?.results[0] as Logged | undefined);
  if (logged !== undefined) return replayOf(logged, IMPORT);
  const existing = new Map(
    ((results[offset]?.results ?? []) as LinkRow[]).flatMap((row) =>
      present(row, now) === null ? [] : [[row.key, row] as const],
    ),
  );
  const room = LINKS_MAX - ((results[offset + 1]?.results[0] as { n: number } | undefined)?.n ?? 0);
  const { creates, replaces, written, writes, problems } = planImport(items, existing, room, overwrite);
  const changed = replaces.filter((item) => item['same'] !== true);
  const planned: ImportResult = { created: creates.length, replaced: replaces.length, problems };
  if (written.length === 0) return ok(planned);
  const statements = importStatements(ctx, { creates, changed, written }, () => respond(planned));
  const outcome = await writeBatch(ctx, IMPORT, statements);
  if ('replayed' in outcome) return outcome.replayed;
  const states = (outcome[outcome.length - 1]?.results ?? []) as { key: string; landed: number; deleted: number }[];
  const lost = states.filter((state) => state.landed !== 1);
  if (lost.length === 0) return ok(planned);
  const result = recount(planned, writes, lost);
  return logRecount(ctx, result, respond);
}

/** The import's writes, planned against the live links read before the batch. */
interface ImportPlan {
  readonly creates: Record<string, unknown>[];
  readonly replaces: Record<string, unknown>[];
  readonly written: { k: string; e: string }[];
  /** Each written key's line, and whether it is a create (else a replacement). */
  readonly writes: Map<string, { readonly line: number; readonly create: boolean }>;
  readonly problems: { line: number; reason: ImportReason }[];
}

/** Plans each item as a create, a replacement or a problem line; creations stop when `room` runs out. */
function planImport(
  items: readonly ImportItem[],
  existing: ReadonlyMap<string, LinkRow>,
  room: number,
  overwrite: boolean,
): ImportPlan {
  let left = room;
  const creates: Record<string, unknown>[] = [];
  const replaces: Record<string, unknown>[] = [];
  const written: { k: string; e: string }[] = [];
  const writes = new Map<string, { readonly line: number; readonly create: boolean }>();
  const problems: { line: number; reason: ImportReason }[] = [];
  for (const { line, key, content } of items) {
    const row = existing.get(key);
    const etag = newEtag();
    const values = {
      k: key,
      t: content.target,
      m: content.path_mode,
      v: content.visibility,
      d: content.description,
      g: content.tags,
      x: content.expire_time,
      e: etag,
    };
    if (row === undefined) {
      if (left <= 0) {
        problems.push({ line, reason: 'LINKS_FULL' });
        continue;
      }
      left -= 1;
      creates.push(values);
    } else if (row.delete_time !== null) {
      problems.push({ line, reason: 'LINK_DELETED' });
      continue;
    } else if (!overwrite) {
      problems.push({ line, reason: 'LINK_EXISTS' });
      continue;
    } else if (sameContent(content, row)) {
      // Nothing to replace: counted as replaced, written as nothing.
      replaces.push({ ...values, same: true });
      continue;
    } else {
      replaces.push({ ...values, o: row.etag, r: row.revision + 1 });
    }
    written.push({ k: key, e: etag });
    writes.set(key, { line, create: row === undefined });
  }
  return { creates, replaces, written, writes, problems };
}

/** The import's batch: the writes, the planned answer's log line when all land, and the read of which landed. */
function importStatements(
  ctx: WriteContext,
  plan: Pick<ImportPlan, 'creates' | 'written'> & { readonly changed: readonly Record<string, unknown>[] },
  /** The planned answer, written only when the request has an ID. */
  response: () => string,
): D1PreparedStatement[] {
  const { db, now } = ctx;
  const writtenJson = JSON.stringify(plan.written);
  return [
    ...purgeStatements(db, now),
    db
      .prepare(
        `INSERT INTO links (${LINK_COLUMNS})
         SELECT j.value->>'k', j.value->>'t', j.value->>'m', j.value->>'v', j.value->>'d', j.value->>'g', j.value->>'x', ?, ?, NULL, NULL, 1, ?, j.value->>'e'
         FROM json_each(?) AS j WHERE true ON CONFLICT (key) DO NOTHING`,
      )
      .bind(now, now, now, JSON.stringify(plan.creates)),
    db
      .prepare(
        `UPDATE links SET target = j.value->>'t', path_mode = j.value->>'m', visibility = j.value->>'v', description = j.value->>'d', tags = j.value->>'g',
         expire_time = j.value->>'x', update_time = ?, revision = j.value->>'r', revision_time = ?, etag = j.value->>'e'
         FROM json_each(?) AS j WHERE links.key = j.value->>'k' AND links.etag = j.value->>'o' AND links.delete_time IS NULL`,
      )
      .bind(now, now, JSON.stringify(plan.changed)),
    db
      .prepare(
        `INSERT INTO link_revisions (key, revision, create_time, ${CONTENT_COLUMNS})
         SELECT l.key, l.revision, l.revision_time, l.target, l.path_mode, l.visibility, l.description, l.tags, l.expire_time
         FROM links AS l JOIN json_each(?) AS j ON l.key = j.value->>'k' AND l.etag = j.value->>'e'`,
      )
      .bind(writtenJson),
    db
      .prepare(
        `DELETE FROM link_revisions WHERE EXISTS (SELECT 1 FROM json_each(?) AS j
         WHERE j.value->>'k' = link_revisions.key AND link_revisions.revision <= (j.value->>'r') - ?)`,
      )
      .bind(JSON.stringify(plan.changed), REVISIONS_KEPT),
    // The planned answer, logged only if every write landed (else the recount below is logged).
    ...(ctx.requestId === ''
      ? []
      : [
          ctx.db
            .prepare(
              `INSERT INTO request_log (request_id, method, name, response, create_time) SELECT ?, ?, ?, ?, ?
               WHERE (SELECT COUNT(*) FROM links AS l JOIN json_each(?) AS j ON l.key = j.value->>'k' AND l.etag = j.value->>'e') = ?`,
            )
            .bind(ctx.requestId, IMPORT.method, IMPORT.name, response(), now, writtenJson, plan.written.length),
        ]),
    // Which writes landed (the link carries the new etag), and whether each key whose write did not is deleted now.
    db
      .prepare(
        `SELECT j.value->>'k' AS key, coalesce(l.etag = j.value->>'e', 0) AS landed, coalesce(l.delete_time IS NOT NULL, 1) AS deleted
         FROM json_each(?) AS j LEFT JOIN links AS l ON l.key = j.value->>'k'`,
      )
      .bind(writtenJson),
  ];
}

/** Logs the recounted answer after the batch, unless another delivery of the request logged its own first. */
async function logRecount(
  ctx: WriteContext,
  result: ImportResult,
  respond: (result: ImportResult) => string,
): Promise<Outcome<ImportResult>> {
  if (ctx.requestId === '') return ok(result);
  try {
    await ctx.db
      .prepare('INSERT INTO request_log (request_id, method, name, response, create_time) VALUES (?, ?, ?, ?, ?)')
      .bind(ctx.requestId, IMPORT.method, IMPORT.name, respond(result), ctx.now)
      .run();
  } catch (error) {
    // Another delivery of this request logged its answer meanwhile: that one is the answer.
    const stored = await selectReplay(ctx).first<Logged>();
    if (stored !== null) return replayOf(stored, IMPORT);
    throw error;
  }
  return ok(result);
}

/** The import's answer when the writes of `lost` did not land: those lines are skipped, and counted out. */
function recount(
  planned: ImportResult,
  writes: ReadonlyMap<string, { readonly line: number; readonly create: boolean }>,
  lost: readonly { key: string; deleted: number }[],
): ImportResult {
  let { created, replaced } = planned;
  const problems = [...planned.problems];
  for (const { key, deleted } of lost) {
    const write = writes.get(key);
    if (write === undefined) continue;
    if (write.create) created -= 1;
    else replaced -= 1;
    problems.push({ line: write.line, reason: deleted === 1 ? 'LINK_DELETED' : 'LINK_EXISTS' });
  }
  return { created, replaced, problems: problems.sort((a, b) => a.line - b.line) };
}
