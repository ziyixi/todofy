/**
 * What a store that restores itself (store.ts) knows of the backup it may have to come back from: whether there is one,
 * whether Storage has said so yet, and which one is not in its rows although it should be. Kept in the object's KV, and
 * read from the pull-back's own record there (@ziyixi/backup-copy).
 */
import { PULL_KEY, pullDue, pullHolds, pullWaits, type PullState } from '@ziyixi/backup-copy';
import { copyDeps, type BackupHostConfig } from './host.ts';
import { BACKUP_KEEP, type BackupStorage } from './job.ts';
import type { SqlBackup } from './write.ts';

/** A new object asks Storage this long whether it holds a copy before it serves; then it asks on. */
export const PULL_PATIENCE_MS = 3_600_000;
/** What nobody has to see at once waits this long for a Storage that is not ready (`expecting`): that takes a person. */
export const EXPECT_MS = 604_800_000; // 7 days
/** What a Storage says that has yet to be connected to Dropbox, or to come back itself. */
const NOT_READY: readonly (string | null)[] = ['storage_not_connected', 'storage_restoring'];
/** An older backup that waits is in the bucket as long as BACKUP_KEEP daily ones; then there is nothing left to say. */
const UNRESTORED_MS = BACKUP_KEEP * 86_400_000;
/** What a new object found when it looked for a backup (the object's KV). */
export const SETTLED_KEY = 'restore_checked';

/**
 * Nothing left to look for; when to look again; `open`: there is no backup here, Storage has not said yet whether it
 * holds one, and the app serves; or `over`: the backup the owner chose over the rows there are, once those are backed up.
 */
type Settled =
  | { readonly done: true }
  | { readonly done: false; readonly again_at: number }
  | { readonly done: false; readonly open: true }
  | { readonly done: false; readonly over: string; readonly since: number };

/** An older backup that was not restored: `store_not_empty`, or why it could not be fetched from Dropbox. */
export interface Unrestored {
  readonly backup: string;
  readonly code: string;
  /** When that was known (ms). */
  readonly at: number;
}

export function findings(storage: BackupStorage, config: BackupHostConfig & { readonly job: SqlBackup }) {
  const copy = () => copyDeps(storage, config);
  const pulled = () => storage.kv.get<PullState>(PULL_KEY);
  const empty = () => config.job.storeIsEmpty(storage.sql);
  const recorded = () => storage.kv.get<Settled>(SETTLED_KEY) ?? null;

  /** What the first look found; `done` once there are rows, however they came. */
  function settled(): Settled | null {
    const found = recorded();
    if (found !== null && 'over' in found) return found;
    return empty() ? found : { done: true };
  }

  return {
    settled,
    record(found: Settled): void {
      storage.kv.put(SETTLED_KEY, found);
    },
    /** The backup the owner chose over the rows there are. */
    chosen() {
      const found = recorded();
      return found !== null && 'over' in found ? found : null;
    },
    /** Storage has not said yet whether it holds a copy. */
    unanswered: () => pullHolds(copy()),
    /** Whether the app may serve: nothing is left to restore, or Storage has not said yet whether there is. */
    serves(): boolean {
      const found = settled();
      return found !== null && (found.done || ('open' in found && pullHolds(copy())));
    },
    /** Whether there is a backup to come back from, and not only a question whether there might be one. */
    known(): boolean {
      const found = settled();
      return (pulled()?.prefix ?? null) !== null || (found !== null && !('open' in found));
    },
    /** The app serves an empty store, and Storage says that it cannot look for a copy yet. */
    expecting: (now: number): boolean =>
      settled()?.done === false &&
      NOT_READY.includes(pullWaits(copy())) &&
      now < (pulled()?.started_at ?? now) + EXPECT_MS,

    /** The backup that came back too late, or not at all, while a new store went on without it. */
    unrestored(now: number): Unrestored | null {
      const found = recorded();
      const pull = pulled();
      // Without a record this store had rows from the start: a copy it lacks is none of its own loss.
      if (found === null || pull?.phase !== 'done' || pull.prefix === null || pull.outcome === null) return null;
      const { prefix: backup, outcome, ended_at: at } = pull;
      if (outcome === 'present' || at === null || now > at + UNRESTORED_MS) return null;
      if (outcome !== 'pulled') return { backup, code: outcome, at };
      return 'open' in found && !empty() ? { backup, code: 'store_not_empty', at } : null;
    },

    /** When a store that does not serve goes on fetching the newest second copy; Infinity once there is none to wait for. */
    pullDue(now: number): number {
      const deps = copy();
      // A copy that was found is waited for however long it takes.
      if (!pullHolds(deps)) return pullDue(deps);
      // A Storage that does not know this app yet holds no copy of it.
      if (pullWaits(deps) === 'caller_not_allowed') return Infinity;
      const enough = (pulled()?.started_at ?? now) + PULL_PATIENCE_MS;
      return now >= enough ? Infinity : Math.min(enough, pullDue(deps));
    },
  };
}
