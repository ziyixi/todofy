/**
 * The coordinator's intake accounting (coordinator.ts `/reserve-ingest` and `/ops/status`), in its own SQLite, never in
 * D1 or a backup:
 *
 * - each reservation of `ingress_reservations` keeps the sender class, the header that carried its SPF pass and the
 *   salted hash of its envelope sender (sender-class.ts), so today's mail counts by class;
 * - `ingest_refusals` counts, per UTC day and reason, every reservation the coordinator refused: `daily_limit` (the
 *   deployment's daily message or byte cap), `capacity` (the logical capacity) and, under INGEST_SENDER_POLICY
 *   `enforce` only, `sender_limit` (untrusted mail's own share, below), and when what refuses began (recordRefusal);
 * - the newest saved upload of real mail (canaries never come through the email handler) and, before the first one,
 *   when this object started counting (`intake_clock`), from which ops status tells how long no mail has arrived
 *   (inbound_silent).
 *
 * Under `enforce`, mail that is not `trusted` gets its own daily share (UNTRUSTED_*), at most UNTRUSTED_PER_SENDER per
 * envelope sender, and none at all while the logical capacity is at UNTRUSTED_CAPACITY_PERCENT or more; the email
 * handler refuses such mail for good (setReject) instead of asking for a retry. Under `observe` nothing is refused for
 * its class. Old rows are deleted with the reservations they count (pruneIntake).
 */
import type { Env } from './types.ts';
import { AUTH_SOURCES, SENDER_CLASSES, senderPolicy, type AuthSource, type SenderClass } from './sender-class.ts';

export const UNTRUSTED_DAILY_MESSAGES = 30;
export const UNTRUSTED_DAILY_BYTES = 32 * 1024 * 1024;
export const UNTRUSTED_PER_SENDER = 5;
export const UNTRUSTED_CAPACITY_PERCENT = 85;
export type Refusal = 'daily_limit' | 'capacity' | 'sender_limit';
const HASH = /^[0-9a-f]{16}$/;

/** A reservation's sender, as the email handler sent it; `unknown` for a field it did not send (an older handler). */
export interface IntakeSender {
  readonly senderClass: SenderClass | 'unknown';
  readonly auth: AuthSource | 'unknown';
  readonly hash: string;
}

/** What `/ops/status` reports of today's intake (ops-core.ts). Times are epoch milliseconds. */
export interface IntakeFacts {
  /** The newest saved real mail's reservation; null before the first. */
  last_saved_at: number | null;
  /** When this object began counting: inbound_silent's start before the first saved mail. */
  since: number;
  /** Today's refused reservations, every reason. */
  rejected: number;
  /** When the newest of what refused them began (recordRefusal); null when that is not known. */
  refusing_since: number | null;
  trusted: number;
  untrusted: number;
  /** Today's reservations whose SPF pass no header of the receiving server carried. */
  auth_none: number;
}

/** Adds the columns and table (additive: a rollback's INSERT names its columns) and starts the count's clock once. */
export function prepareIntake(storage: Pick<DurableObjectStorage, 'sql'>): void {
  const columns = new Set(
    storage.sql
      .exec<{ name: string }>('PRAGMA table_info(ingress_reservations)')
      .toArray()
      .map((column) => column.name),
  );
  for (const name of ['cls', 'auth', 'sender'])
    if (!columns.has(name)) storage.sql.exec(`ALTER TABLE ingress_reservations ADD COLUMN ${name} TEXT`);
  storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS ingest_refusals(day TEXT NOT NULL,reason TEXT NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(day,reason))',
  );
  const refusals = storage.sql.exec<{ name: string }>('PRAGMA table_info(ingest_refusals)').toArray();
  if (!refusals.some((column) => column.name === 'began_ms'))
    storage.sql.exec('ALTER TABLE ingest_refusals ADD COLUMN began_ms INTEGER');
  storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS intake_clock(id INTEGER PRIMARY KEY CHECK(id=1),since INTEGER NOT NULL)',
  );
  storage.sql.exec('INSERT OR IGNORE INTO intake_clock(id,since) VALUES(1,?)', Date.now());
}

export function readIntakeSender(input: Record<string, unknown>): IntakeSender {
  const senderClass = SENDER_CLASSES.find((value) => value === input.sender_class) ?? 'unknown';
  const auth = AUTH_SOURCES.find((value) => value === input.auth) ?? 'unknown';
  return {
    senderClass,
    auth,
    hash: typeof input.sender_hash === 'string' && HASH.test(input.sender_hash) ? input.sender_hash : '',
  };
}

/** Under `enforce`, why untrusted (or unclassified) mail of `size` bytes gets no reservation today; null otherwise. */
export function untrustedRefusal(
  sql: SqlStorage,
  env: Pick<Env, 'INGEST_SENDER_POLICY'>,
  request: { day: string; sender: IntakeSender; size: number },
  capacity: { used_bytes: number; limit_bytes: number },
): Refusal | null {
  const { day, sender, size } = request;
  if (senderPolicy(env) !== 'enforce' || sender.senderClass === 'trusted') return null;
  if (capacity.limit_bytes > 0 && capacity.used_bytes * 100 >= capacity.limit_bytes * UNTRUSTED_CAPACITY_PERCENT)
    return 'sender_limit';
  const share = sql
    .exec<{ count: number; bytes: number; mine: number }>(
      `SELECT count(*) count,COALESCE(sum(size),0) bytes,COALESCE(sum(sender=?),0) mine FROM ingress_reservations
      WHERE day=? AND (cls IS NULL OR cls<>'trusted')`,
      sender.hash,
      day,
    )
    .one();
  if (share.count >= UNTRUSTED_DAILY_MESSAGES || share.bytes + size > UNTRUSTED_DAILY_BYTES) return 'sender_limit';
  return sender.hash && share.mine >= UNTRUSTED_PER_SENDER ? 'sender_limit' : null;
}

/**
 * Counts one refusal. A share of the day that is used up stays so until the day ends, also when what used it up is
 * repaired: all it refuses is the failure that began with its first refusal. Any refusal for want of capacity is a new
 * one.
 */
export function recordRefusal(sql: SqlStorage, day: string, reason: Refusal, now: number): void {
  const anew = reason === 'capacity' ? ',began_ms=excluded.began_ms' : '';
  sql.exec(
    `INSERT INTO ingest_refusals(day,reason,n,began_ms) VALUES(?,?,1,?)
    ON CONFLICT(day,reason) DO UPDATE SET n=n+1${anew}`,
    day,
    reason,
    now,
  );
}

/** Bounded: today's reservations (at most the daily message cap), three refusal rows and two one-row reads. */
export function intakeFacts(sql: SqlStorage, day: string): IntakeFacts {
  const saved = sql
    .exec<{ created: number }>(
      "SELECT created FROM ingest_uploads INDEXED BY ingest_uploads_status WHERE status='saved' ORDER BY seq DESC LIMIT 1",
    )
    .toArray()
    .at(0);
  const today = sql
    .exec<{ trusted: number; untrusted: number; auth_none: number }>(
      `SELECT COALESCE(sum(cls='trusted'),0) trusted,COALESCE(sum(cls='untrusted'),0) untrusted,
      COALESCE(sum(auth='none'),0) auth_none FROM ingress_reservations WHERE day=?`,
      day,
    )
    .one();
  const refused = sql
    .exec<{ n: number; began: number | null }>(
      'SELECT COALESCE(sum(n),0) n,max(began_ms) began FROM ingest_refusals WHERE day=?',
      day,
    )
    .one();
  const since = sql.exec<{ since: number }>('SELECT since FROM intake_clock WHERE id=1').one().since;
  return {
    last_saved_at: saved ? saved.created : null,
    since,
    rejected: refused.n,
    refusing_since: refused.began,
    ...today,
  };
}

export function pruneIntake(sql: SqlStorage, beforeDay: string): void {
  sql.exec('DELETE FROM ingest_refusals WHERE day<?', beforeDay);
}
