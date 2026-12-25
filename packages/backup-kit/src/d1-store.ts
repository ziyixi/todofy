/**
 * The whole backup of an app whose data is in D1, in the object that keeps its clock: `backupHost` (host.ts) and before
 * it the way back (d1-restore.ts), as store.ts does it for an object's own rows. A database without a row is one that was
 * lost, and nobody has to notice it first: the object fetches the newest second copy from Dropbox when the bucket is
 * empty too (a new account), and restores the newest backup. Until that is settled nothing may write to the database:
 *
 *   this.backup = d1StoreHost(ctx.storage, { db: env.DB, backup: LINKS_BACKUP, bucket: env.BACKUPS, copies: env.BACKUP_COPIES });
 *
 * and the app refuses its calls while `serves()` is false (a Worker beside the object asks through `d1Gate`).
 *
 * An empty database is never backed up: the newest backup would be one of nothing, and the copies retire by age.
 */
import { PULL_KEY, pullDue, pullWaits, runCopy, type CopyDeps, type PullState } from '@ziyixi/backup-copy';
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import { type D1BackupConfig, d1Backup } from './d1.ts';
import {
  D1_RESTORE_AGAIN_MS,
  d1Restore,
  type D1Restore,
  type D1RestoreConfig,
  type D1RestoreRefusal,
  type D1RestoreState,
} from './d1-restore.ts';
import { backupHost, copyDeps, type BackupHost, type BackupHostConfig } from './host.ts';
import type { BackupJob, BackupStorage } from './job.ts';
import { RESTORE_KEY, RESTORE_RETRY_MS } from './restore.ts';
import { PULL_PATIENCE_MS, SETTLED_KEY, type StoreReport } from './store.ts';

/** What the object knows of its database (its KV). */
type Settled =
  /** Rows were seen, or there is nothing to restore. */
  | { readonly done: true; readonly rows: boolean }
  /** Empty, and looking for a backup. */
  | {
      readonly done: false;
      readonly again_at: number;
      /** Storage said that it has no Dropbox yet, or restores itself: it is waited for however long that takes. */
      readonly storage_waits?: true;
      /** Storage never said a word: the app serves its empty database, and a copy that turns up may still fill it. */
      readonly serves?: true;
    };

const NOTHING_TO_RESTORE: readonly D1RestoreRefusal[] = ['backup_not_found', 'backup_empty'];
/** How a search in Dropbox ends when it lost nothing; after any other end there is a copy that could not be read. */
const SOUND_PULLS: readonly (string | null | undefined)[] = [undefined, null, 'none', 'present', 'pulled'];
/** What Storage answers itself while it cannot serve a copy yet. */
const STORAGE_WAITS: readonly (string | null)[] = ['storage_not_connected', 'storage_restoring'];
/** Steps one call takes to settle an empty database: the listing, the look for a backup and what is in between. */
const SETTLE_STEPS = 5;
/** A request waits this long for the steps, its own or an earlier one's; they go on without it. */
const PATIENCE_MS = 5_000;
const POLL_MS = 50;

export interface D1StoreConfig extends Omit<BackupHostConfig, 'job'> {
  readonly db: D1Database;
  readonly backup: D1BackupConfig;
  readonly restore?: D1RestoreConfig;
}

export interface D1StoreHost extends Omit<BackupHost, 'due' | 'report'> {
  due(now: number): number;
  /** `restoring` as a store host says it (store.ts): the app does not serve. */
  report(now?: number): StoreReport;
  /**
   * Whether the database may be used. The first call on an empty one takes the steps that settle it when they are quick,
   * so an app without a backup serves its first request; the caller sets the Alarm for `due` afterwards.
   */
  serves(now: number): Promise<boolean>;
}

/** What is known of the database, and the way from an empty one to one that serves. */
interface Settling {
  /** Rows were seen: the database is backed up. */
  hasRows(): boolean;
  /** The app may use the database. */
  serving(): boolean;
  /** The database was seen, and it does not serve. */
  restoring(): boolean;
  /** When the database is looked at next, unless it has rows. */
  due(now: number): number;
  /** Looks, and takes the steps that are due until the database serves or has to wait. A restore's are the Alarm's. */
  settle(now: number, alarm: boolean): Promise<void>;
}

function settling(storage: BackupStorage, config: BackupHostConfig, restore: D1Restore, from: R2Bucket): Settling {
  const { kv } = storage;
  /** This object has seen rows and no restore. */
  let filled = false;
  // A new D1 binding may replace a database the same object previously knew.
  let checked = false;
  /** When an empty database that serves is looked at again, and one that did not answer. */
  let lookAgain = 0;

  const settled = () => kv.get<Settled>(SETTLED_KEY);
  const settle = (state: Settled) => {
    kv.put(SETTLED_KEY, state);
  };
  /** The restore under way, a failed one too. */
  const running = () => {
    const state = kv.get<D1RestoreState>(RESTORE_KEY);
    return state?.phase === 'done' ? undefined : state;
  };
  const copy = (): CopyDeps => copyDeps(storage, config);
  const serving = () => {
    const known = settled();
    return checked && (filled || known?.done === true || known?.serves === true);
  };

  /** When to go on fetching the newest second copy; Infinity once there is none to fetch. */
  const pull = (): number => {
    // A Storage that does not know this app holds no copy of it.
    return pullWaits(copy()) === 'caller_not_allowed' ? Infinity : pullDue(copy());
  };

  /** Notes what the wait for Storage means for the app: closed as long as it may have a copy. */
  function noteWait(now: number): void {
    const known = settled();
    if (known?.done !== false) return;
    const pulling = kv.get<PullState>(PULL_KEY);
    const waits = known.storage_waits === true || STORAGE_WAITS.includes(pullWaits(copy()));
    const silent = pulling?.phase === 'listing' && !waits && now >= pulling.started_at + PULL_PATIENCE_MS;
    settle({
      done: false,
      again_at: known.again_at,
      ...(waits ? { storage_waits: true } : {}),
      ...(silent ? { serves: true } : {}),
    });
  }

  /** Looks at the database and brings what is known of it up to date. */
  async function look(now: number): Promise<void> {
    const { restoring: marked, empty } = await restore.look();
    checked = true;
    lookAgain = 0;
    const known = settled();
    const state = running();
    if (marked !== null) {
      if (state?.backup !== marked) kv.put(RESTORE_KEY, restore.resume(marked, now));
      if (known?.done !== false || known.serves) settle({ done: false, again_at: now });
      return;
    }
    // Over, or it was of another database.
    if (state !== undefined) kv.delete(RESTORE_KEY);
    if (!empty) {
      filled = true;
      if (known?.done !== true || !known.rows) settle({ done: true, rows: true });
    } else if (known === undefined || (known.done && known.rows)) settle({ done: false, again_at: now });
    // Only an idle empty database waits an hour. Active pulls and restores own their next step.
    else if (known.done) lookAgain = now + D1_RESTORE_AGAIN_MS;
  }

  async function restoreStep(state: D1RestoreState, now: number): Promise<void> {
    const next = await restore.step(state, limitedBucket(from), now);
    kv.put(RESTORE_KEY, next);
    if (next.phase !== 'done') return;
    settle({ done: true, rows: false });
    config.job.startOver(storage, now);
  }

  /** Starts the restore of the newest backup, if there is one. */
  async function start(now: number): Promise<void> {
    const started = await restore.start(limitedBucket(from), now);
    if (typeof started !== 'string') {
      kv.put(RESTORE_KEY, started);
      settle({ done: false, again_at: now });
      return;
    }
    console.log(JSON.stringify({ restore: { not_started: started } }));
    const pulled = kv.get<PullState>(PULL_KEY);
    const nothing =
      NOTHING_TO_RESTORE.includes(started) && (pulled?.phase !== 'done' || SOUND_PULLS.includes(pulled.outcome));
    settle(nothing ? { done: true, rows: false } : { done: false, again_at: now + D1_RESTORE_AGAIN_MS });
  }

  /** When the next step toward a settled database is due. */
  function stepDue(now: number): number {
    const state = running();
    if (state !== undefined) return state.next_at;
    const pulling = pull();
    if (pulling !== Infinity) return pulling;
    const known = settled();
    return known?.done === false ? known.again_at : now;
  }

  async function steps(now: number, alarm: boolean): Promise<void> {
    for (let step = 0; step < SETTLE_STEPS; step++) {
      await look(now);
      if (settled()?.done === true || stepDue(now) > now) return;
      const state = running();
      if (state !== undefined && !alarm) return;
      if (state !== undefined) await restoreStep(state, now);
      else if (pull() === Infinity) await start(now);
      else {
        await runCopy(copy(), now);
        noteWait(now);
      }
    }
  }

  return {
    hasRows: () => filled,
    serving,
    restoring: () => settled() !== undefined && !serving(),
    due: (now) => Math.max(settled()?.done === true ? 0 : stepDue(now), lookAgain),
    async settle(now, alarm) {
      if (filled) return;
      try {
        await steps(now, alarm);
      } catch (error) {
        lookAgain = now + RESTORE_RETRY_MS;
        console.log(JSON.stringify({ restore: { look: error instanceof Error ? error.name : 'unknown' } }));
        // A database that does not answer is as it was last seen.
        if (!checked || settled() === undefined) throw error;
      }
    },
  };
}

/** Without a bucket there is no backup and nothing to come back from: the database serves as it is. */
const UNBOUND: Settling = {
  hasRows: () => true,
  serving: () => true,
  restoring: () => false,
  due: () => Infinity,
  settle: () => Promise.resolve(),
};

export function d1StoreHost(storage: BackupStorage, config: D1StoreConfig): D1StoreHost {
  const { db, bucket } = config;
  const daily = d1Backup(db, config.backup);
  const job: BackupJob = {
    ...daily,
    manualFacts: (...from) => ({ ...daily.manualFacts(...from), empty: !database.hasRows() }),
  };
  const restore = d1Restore(db, config.backup, config.restore);
  const database = bucket === undefined ? UNBOUND : settling(storage, { ...config, job }, restore, bucket);
  const host = backupHost(storage, { ...config, job });
  /** One call at a time takes the steps. */
  let busy = false;
  async function settle(now: number, alarm: boolean): Promise<void> {
    busy = true;
    try {
      await database.settle(now, alarm);
    } finally {
      busy = false;
    }
  }

  return {
    ...host,

    due(now) {
      if (busy) return now + PATIENCE_MS;
      return database.hasRows() ? host.due() : database.due(now);
    },

    async serves(now) {
      const pause = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
      const own = busy ? undefined : settle(now, false);
      for (let waited = 0; busy && waited < PATIENCE_MS; waited += POLL_MS)
        await (own === undefined ? pause() : Promise.race([own, pause()]));
      return !busy && database.serving();
    },

    async step(now) {
      if (busy) return;
      await settle(now, true).catch(() => undefined);
      if (database.hasRows()) await host.step(now);
    },

    report: (now) => ({ ...host.report(now), restoring: database.restoring(), unrestored: null }),
  };
}
