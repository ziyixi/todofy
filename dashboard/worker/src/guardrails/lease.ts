/**
 * The repair run's locks (docs/design.md §14): ops_fix_list locks each item it hands out, for the policy's lock maximum,
 * with an id and a token of its own (stored hashed). The item's report is taken while the lock is its last handout: under
 * it, or after it ended while no newer one was taken (a merge on GitHub can land just before its end, and the run reports
 * after its deploy).
 */
import type { ReadRows } from '../items/audit.ts';

export interface FixLock {
  readonly item: number;
  readonly lock_id: string;
  readonly token_hash: string;
  readonly taken_at: number;
  readonly expires_at: number;
}

type FixLockRow = FixLock & Record<string, SqlStorageValue>;

/** A lock as it is handed out: its id and the hash of its token. */
interface Handout {
  readonly lock_id: string;
  readonly hash: string;
}

export class Leases {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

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

  /** Locks `item` until `until` with the handout's lock id and token hash, in place of any lock it had. */
  takeLock(item: number, handout: Handout, now: number, until: number): void {
    // The last two columns are of releases before the cards (schema.ts).
    this.sql.exec(
      `INSERT INTO ops_fix_locks (item, lock_id, token_hash, taken_at, expires_at, approval, ci_failures) VALUES (?1, ?2, ?3, ?4, ?5, ?2, 0)
      ON CONFLICT (item) DO UPDATE SET lock_id = excluded.lock_id, token_hash = excluded.token_hash, taken_at = excluded.taken_at,
      expires_at = excluded.expires_at, approval = excluded.approval, ci_failures = excluded.ci_failures`,
      item,
      handout.lock_id,
      handout.hash,
      now,
      until,
    );
  }

  /** `item`'s last handout, when it is lock `lockId` with the token of `tokenHash`: held, or ended and not replaced. */
  lastHandout(item: number, lockId: string, tokenHash: string): FixLock | null {
    const lock = this.lock(item);
    return lock !== null && lock.lock_id === lockId && lock.token_hash === tokenHash ? lock : null;
  }

  /** Ends `item`'s lock at `now`: its run is no longer waited for, but may still say how the repair ended (lastHandout). */
  end(item: number, now: number): void {
    this.sql.exec('UPDATE ops_fix_locks SET expires_at = min(expires_at, ?) WHERE item = ?', now, item);
  }

  release(item: number): void {
    this.sql.exec('DELETE FROM ops_fix_locks WHERE item = ?', item);
  }
}
