/**
 * The ops round's lease and a fix run's item lock (docs/design.md §14, DESIGN 4.2 #2 and the private policy's "Fix
 * runs" and "Agent missing").
 *
 * - A round checks in only inside an `ops_round` window of the policy (local times in its zone), at most
 *   ROUNDS_PER_SLOT times per slot, one holder at a time. Its lease has a server-random id and token (stored hashed)
 *   and ends at the policy's lease maximum: a round that did not end normally by then has failed (`expired`). Every
 *   other `/ops` write of the round carries the lease's id and token.
 * - Agent missing counts scheduled slots, not hours: a slot is missed when no round that checked in inside its window
 *   ended normally by the window's close plus the lease maximum. Only the slots whose window opened after the last
 *   normally ended round checked in count, so the next normal end clears it; before any did, the first round's own
 *   slot and those after it count. Before the first round ever checked in nothing is judged, and since the agent mode
 *   last changed only the later slots count. Fix runs never count.
 * - A fix run takes no lease: ops_fix_list locks each approved item it hands out, for the policy's lock maximum, with
 *   its own id and token. Its report is taken while the lock is the item's last handout, whatever the window or the
 *   agent mode by then: under the lock, or after it ended while no newer one was taken (a merge on GitHub can land just
 *   before its end, and the run reports after its deploy). CI failures count per approval across runs. An item waiting
 *   for the owner that the run may only explain is locked the same way, with `explain` for its approval (gate-round.ts).
 */
import type { ReadRows } from '../items/audit.ts';
import type { PolicySection } from '../ops-policy.ts';
import { MINUTE_MS } from '../time.ts';
import { ROUNDS_MAX } from './schema.ts';
import { slotsBetween } from './windows.ts';

/** An explanation lock's `approval` (lease.ts takeLock): it approves nothing, so no fix's CI failures carry over to it. */
export const EXPLAIN_LOCK = 'explain';
/** Check-ins one slot takes at most (a retry after a round that ended). */
export const ROUNDS_PER_SLOT = 2;
export const ROUND_RUNNING = 'running';
export const ROUND_EXPIRED = 'expired';

export interface Round {
  readonly lease_id: string;
  readonly slot: number;
  readonly started_at: number;
  readonly expires_at: number;
  readonly ended_at: number | null;
  /** `running`, `ok`, `expired` or the round's own failure code. */
  readonly outcome: string;
}

interface RoundRow extends Record<string, SqlStorageValue> {
  lease_id: string;
  token_hash: string;
  slot: number;
  started_at: number;
  expires_at: number;
  ended_at: number | null;
  outcome: string;
}

/** A round as of `now`: a running one past its lease is expired. */
export function asOf(round: Round, now: number): Round {
  return round.outcome === ROUND_RUNNING && round.expires_at <= now
    ? { ...round, outcome: ROUND_EXPIRED, ended_at: round.expires_at }
    : round;
}

export type LeaseCheck = 'ok' | 'lease_invalid' | 'lease_expired';

export interface FixLock {
  readonly item: number;
  readonly lock_id: string;
  readonly token_hash: string;
  readonly taken_at: number;
  readonly expires_at: number;
  /** The fingerprint of the approval the lock works on. */
  readonly approval: string;
  readonly ci_failures: number;
}

type FixLockRow = FixLock & Record<string, SqlStorageValue>;

/** A fix run's lock as it is handed out: its id and the hash of its token. */
interface FixHandout {
  readonly lock_id: string;
  readonly hash: string;
}

/**
 * The slots missed in a row at `now` (null: not judged): those whose `ops_round` window opened after the last normally
 * ended round checked in (or, before any, from the first round's own slot on; and never before `since`, the agent
 * mode's last change) and whose deadline (window close plus the lease maximum) passed. A function, so that HomeState's
 * digest reads it without the rest of the class.
 */
export function missedSlots(
  readRows: ReadRows,
  policy: PolicySection,
  now: number,
  since: number | null,
): number | null {
  const window = policy.windows.ops_round;
  const ok = readRows<{ started_at: number }>(
    "SELECT started_at FROM ops_rounds WHERE outcome = 'ok' ORDER BY started_at DESC LIMIT 1",
  )[0];
  // Before any normal end the first round's slot counts too: start just before its window opened.
  const first =
    ok === undefined
      ? readRows<{ slot: number }>('SELECT slot FROM ops_rounds ORDER BY started_at LIMIT 1')[0]
      : undefined;
  const start =
    ok?.started_at ?? (first === undefined ? undefined : first.slot - window.open_before_minutes * MINUTE_MS - 1);
  if (start === undefined) return null;
  const base = Math.max(start, since ?? -Infinity);
  const grace = policy.lease.max_minutes * MINUTE_MS;
  return slotsBetween(window, policy.time_zone, base, now).filter((slot) => slot.closes + grace <= now).length;
}

export class Leases {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  private rounds(query: string, ...values: SqlStorageValue[]): Round[] {
    return this.readRows<RoundRow>(query, ...values).map(
      ({ lease_id, slot, started_at, expires_at, ended_at, outcome }) => ({
        lease_id,
        slot,
        started_at,
        expires_at,
        ended_at,
        outcome,
      }),
    );
  }

  /** The round holding the lease at `now`, if any. */
  holder(now: number): Round | null {
    return (
      this.rounds(
        "SELECT * FROM ops_rounds WHERE outcome = 'running' AND expires_at > ? ORDER BY started_at DESC LIMIT 1",
        now,
      )[0] ?? null
    );
  }

  /** Marks the running rounds past their lease expired: they failed. */
  expire(now: number): void {
    this.sql.exec(
      "UPDATE ops_rounds SET outcome = 'expired', ended_at = expires_at WHERE outcome = 'running' AND expires_at <= ?",
      now,
    );
  }

  /** Check-ins of slot `slot` so far. */
  checkIns(slot: number): number {
    return this.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_rounds WHERE slot = ?', slot)[0]?.n ?? 0;
  }

  /** Starts a round of `slot` holding lease `leaseId` (token hash `tokenHash`) until the policy's lease maximum. */
  start(policy: PolicySection, leaseId: string, tokenHash: string, slot: number, now: number): Round {
    this.sql.exec(
      'DELETE FROM ops_rounds WHERE lease_id IN (SELECT lease_id FROM ops_rounds ORDER BY started_at DESC LIMIT -1 OFFSET ?)',
      ROUNDS_MAX - 1,
    );
    const round: Round = {
      lease_id: leaseId,
      slot,
      started_at: now,
      expires_at: now + policy.lease.max_minutes * MINUTE_MS,
      ended_at: null,
      outcome: ROUND_RUNNING,
    };
    this.sql.exec(
      'INSERT INTO ops_rounds (lease_id, token_hash, slot, started_at, expires_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      leaseId,
      tokenHash,
      slot,
      now,
      round.expires_at,
      ROUND_RUNNING,
    );
    return round;
  }

  /** Whether `leaseId` with the token of `tokenHash` holds a running lease at `now`. */
  check(leaseId: string, tokenHash: string, now: number): LeaseCheck {
    const row = this.readRows<RoundRow>('SELECT * FROM ops_rounds WHERE lease_id = ?', leaseId)[0];
    if (row?.token_hash !== tokenHash) return 'lease_invalid';
    if (row.outcome !== ROUND_RUNNING) return row.outcome === ROUND_EXPIRED ? 'lease_expired' : 'lease_invalid';
    return row.expires_at > now ? 'ok' : 'lease_expired';
  }

  /** Ends the running round `leaseId` at `now` with `outcome` (ROUND_OK: normally). */
  end(leaseId: string, outcome: string, now: number): void {
    this.sql.exec(
      "UPDATE ops_rounds SET outcome = ?, ended_at = ? WHERE lease_id = ? AND outcome = 'running'",
      outcome,
      now,
      leaseId,
    );
  }

  /** Round `leaseId`, or null. */
  get(leaseId: string): Round | null {
    return this.rounds('SELECT * FROM ops_rounds WHERE lease_id = ?', leaseId)[0] ?? null;
  }

  /** The newest round that ended (normally or not) by `now`, with expiry applied. */
  lastFinished(now: number): Round | null {
    const recent = this.rounds('SELECT * FROM ops_rounds ORDER BY started_at DESC LIMIT 2').map((round) =>
      asOf(round, now),
    );
    return recent.find((round) => round.outcome !== ROUND_RUNNING) ?? null;
  }

  // ---- fix runs ------------------------------------------------------------------------------------------

  lock(item: number): FixLock | null {
    return this.readRows<FixLockRow>('SELECT * FROM ops_fix_locks WHERE item = ?', item)[0] ?? null;
  }

  /** The items whose lock holds at `now`. */
  locked(now: number): Set<number> {
    return new Set(
      this.readRows<{ item: number }>('SELECT item FROM ops_fix_locks WHERE expires_at > ?', now).map(
        (row) => row.item,
      ),
    );
  }

  /** Whether a fix run holds an approved item at `now` (an item it only explains does not count). */
  fixing(now: number): boolean {
    const held = 'SELECT 1 AS held FROM ops_fix_locks WHERE expires_at > ? AND approval != ? LIMIT 1';
    return this.readRows(held, now, EXPLAIN_LOCK).length > 0;
  }

  /**
   * Locks `item` for a fix run of the approval `approval` until `until` with the handout's lock id and token hash; its
   * CI failures carry over while the approval is the same.
   */
  takeLock(item: number, handout: FixHandout, approval: string, now: number, until: number): void {
    const previous = this.lock(item);
    const failures = previous !== null && previous.approval === approval ? previous.ci_failures : 0;
    this.sql.exec(
      `INSERT INTO ops_fix_locks (item, lock_id, token_hash, taken_at, expires_at, approval, ci_failures) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (item) DO UPDATE SET lock_id = excluded.lock_id, token_hash = excluded.token_hash, taken_at = excluded.taken_at,
      expires_at = excluded.expires_at, approval = excluded.approval, ci_failures = excluded.ci_failures`,
      item,
      handout.lock_id,
      handout.hash,
      now,
      until,
      approval,
      failures,
    );
  }

  /**
   * Whether lock `lockId` with the token of `tokenHash` is `item`'s last handout: it holds, or it ended and no newer one
   * replaced it (a report releases it once it is done with).
   */
  lastHandout(item: number, lockId: string, tokenHash: string): boolean {
    const lock = this.lock(item);
    return lock !== null && lock.lock_id === lockId && lock.token_hash === tokenHash;
  }

  /** Counts one CI failure against the item's approval; answers the count. */
  ciFailed(item: number): number {
    this.sql.exec('UPDATE ops_fix_locks SET ci_failures = ci_failures + 1 WHERE item = ?', item);
    return this.lock(item)?.ci_failures ?? 0;
  }

  /** Releases the item's lock and its count (the approval is done with). */
  release(item: number): void {
    this.sql.exec('DELETE FROM ops_fix_locks WHERE item = ?', item);
  }
}
