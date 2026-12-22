/**
 * Storage's own backup, whole (docs/backup.md): the daily job into its bucket (backup.ts), its second copy in Dropbox,
 * in its own namespace among those it keeps for the apps, and the way back (restore.ts) without anybody asking. Until
 * that way back is settled the store is shut: nothing is written to it, no caller is served and no other job runs, so
 * no total, tier, cleanup or retention ever acts on a store that is only empty because its account is new.
 *
 * An empty store looks once in its bucket, then, on a new account, whose bucket is empty too, in Dropbox: it waits for
 * the owner's connection, puts the newest complete copy back into the bucket and restores it around that connection. A
 * Dropbox without any copy is a new installation, which opens in the same call that connected it (`connected`). What
 * an app does after an hour (@ziyixi/backup-kit storeHost: open empty), Storage never does: every other app's copies
 * stand behind it. A look that fails is repeated hourly; a copy that turns out damaged is passed over for the one
 * before it.
 */
import {
  copyStale,
  PULL_KEY,
  runPull,
  type BackupObjects,
  type CopyFacts,
  type PullState,
} from '@ziyixi/backup-copy';
import { backupStatusView, restoreView, secondCopyView, type BackupStatusView } from '@ziyixi/backup-kit';
import { backupHost, copyDeps } from '@ziyixi/backup-kit/host';
import { RESTORE_AGAIN_MS, SETTLED_KEY } from '@ziyixi/backup-kit/store';
import type { JobReport } from '@ziyixi/worker-jobs';
import { BACKUP_STALE_MS, backupJob, storeIsEmpty, type BackupFacts, type BackupStorage } from './backup.ts';
import {
  restoreProgress,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startRestore,
  type StartedRestore,
} from './restore.ts';

/** A look that could not be made at all (R2 or Dropbox did not answer) comes again this soon. */
export const LOOK_RETRY_MS = 60_000;

/**
 * Whether the store serves. `unconnected`: empty, and only the owner's Dropbox can say whether that is right.
 * `restoring`: being filled, or looking for what to fill it with. `stuck`: connected, but the last look failed; the
 * owner may connect another Dropbox or name a backup.
 */
export type Standing = 'open' | 'unconnected' | 'restoring' | 'stuck';

/** What the look for a backup came to (the object's KV). */
type Look =
  | { readonly done: true }
  | {
      readonly done: false;
      readonly place: 'bucket' | 'dropbox';
      readonly again_at: number;
      /** Why the last look failed; null while none did. */
      readonly code: string | null;
      /** Copies found damaged, passed over by the next look. */
      readonly damaged: readonly string[];
    };
type Looking = Extract<Look, { done: false }>;

const FIRST_LOOK: Looking = { done: false, place: 'bucket', again_at: 0, code: null, damaged: [] };

/** A namespace that can be read back. */
export type Copies = Required<BackupObjects>;

export interface OwnBackupConfig {
  readonly bucket: R2Bucket | undefined;
  /** Storage's own namespace; undefined when the deployment names none: then there is no second copy. */
  readonly copies: Copies | undefined;
  /** Whether Dropbox is connected. */
  readonly connected: () => boolean;
}

export interface OwnReport {
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts | null;
  /** The daily job's record; absent without the bucket. */
  readonly job?: JobReport;
}

export interface OwnBackup {
  standing(): Standing;
  /** When the next step is due: Infinity for none. */
  due(now: number): number;
  /** Takes the step due at `now`; answers when the next is, when that is later than `due` says. */
  step(now: number): Promise<number | null>;
  /** The owner connected Dropbox: an empty store looks again, and a new installation opens before this answers. */
  connected(now: number): Promise<void>;
  /** RestoreBackup: starts (or resumes) the restore of `named`, or of the newest backup in the bucket. */
  start(named: string, now: number): Promise<StartedRestore>;
  report(now: number): OwnReport;
  /** GetBackupStatus (common.backup.v1). */
  status(now: number): BackupStatusView;
}

/** The copies but the damaged ones: a pull then finds the newest of the others. */
function without(copies: Copies, damaged: readonly string[]): Copies {
  if (damaged.length === 0) return copies;
  const kept = (object: unknown) => {
    const key = (object as { key?: unknown }).key;
    return typeof key !== 'string' || !damaged.some((prefix) => key.startsWith(prefix));
  };
  return {
    create: (key, sizeBytes, contentHash, body) => copies.create(key, sizeBytes, contentHash, body),
    stat: (key) => copies.stat(key),
    get: (key) => copies.get(key),
    async list(prefix, cursor, pageSize) {
      const page = (await copies.list(prefix, cursor, pageSize)) as { objects?: unknown };
      return Array.isArray(page.objects) ? { ...page, objects: page.objects.filter(kept) } : page;
    },
  };
}

export function ownBackup(storage: BackupStorage, { bucket, copies, connected }: OwnBackupConfig): OwnBackup {
  const config = { job: backupJob, bucket, copies };
  const host = backupHost(storage, config);
  /** The step being taken: an Alarm and the owner's connection never take two at once. */
  let taking: Promise<number | null> | null = null;

  const look = (): Look => storage.kv.get<Look>(SETTLED_KEY) ?? FIRST_LOOK;
  /** The look still to be made or repeated; null once the store has rows, however they came. */
  function looking(): Looking | null {
    if (bucket === undefined) return null;
    const last = look();
    return last.done || !storeIsEmpty(storage.sql) ? null : last;
  }
  const put = (next: Look) => {
    storage.kv.put(SETTLED_KEY, next);
  };

  /** Restores `named` ('' the newest backup in the bucket); null when it started. */
  async function restoreFrom(named: string, now: number): Promise<string | null> {
    const started = await startRestore(storage, bucket, named, now);
    if (!started.ok) return started.code;
    put({ done: true });
    return null;
  }

  async function lookInBucket(last: Looking, now: number): Promise<void> {
    const refused = await restoreFrom('', now);
    if (refused === null) return;
    if (refused !== 'backup_not_found') put({ ...last, again_at: now + RESTORE_AGAIN_MS, code: refused });
    else put(copies === undefined ? { done: true } : { ...last, place: 'dropbox', again_at: now, code: null });
  }

  async function lookInDropbox(last: Looking, now: number): Promise<void> {
    if (copies === undefined) return;
    const { next } = await runPull(copyDeps(storage, { ...config, copies: without(copies, last.damaged) }), now);
    const pull = storage.kv.get<PullState>(PULL_KEY);
    if (pull?.phase !== 'done') {
      put({ ...last, again_at: next, code: pull?.outcome ?? null });
      return;
    }
    const { outcome, prefix } = pull;
    if (outcome === 'none' && last.damaged.length === 0) {
      put({ done: true });
      return;
    }
    if (outcome === 'pulled' || outcome === 'present') {
      const refused = await restoreFrom(prefix ?? '', now);
      if (refused === null) return;
      put({ ...last, again_at: now + RESTORE_AGAIN_MS, code: refused });
    } else if (outcome === 'none') put({ ...last, again_at: now + RESTORE_AGAIN_MS, damaged: [] });
    // The copy itself is wrong, and stayed so over its repeats: the one before it is better than none.
    else put({ ...last, again_at: now, code: outcome, damaged: [...last.damaged, prefix ?? ''] });
    storage.kv.delete(PULL_KEY);
  }

  async function lookAgain(last: Looking, now: number): Promise<void> {
    try {
      await (last.place === 'bucket' ? lookInBucket(last, now) : lookInDropbox(last, now));
    } catch {
      put({ ...last, again_at: now + LOOK_RETRY_MS, code: 'storage_error' });
    }
    const after = look();
    console.log(JSON.stringify({ own_backup: after.done ? { settled: true } : { place: after.place, code: after.code } }));
  }

  function due(now: number): number {
    const restore = restoreState(storage);
    if (restore?.phase === 'running') return now;
    if (restore?.phase === 'failed') return (restore.finished_at ?? now) + RESTORE_AGAIN_MS;
    const last = looking();
    if (last === null) return host.due();
    return last.place === 'dropbox' && !connected() ? Infinity : last.again_at;
  }

  async function take(now: number): Promise<number | null> {
    const restore = restoreState(storage);
    if (restore?.phase === 'failed') await startRestore(storage, bucket, restore.backup, now);
    // A failed step says itself when it is worth repeating.
    if (restoreUnfinished(storage)) return restoreStep(storage, bucket, now);
    const last = looking();
    if (last !== null) await lookAgain(last, now);
    // Once nothing is left to come back, the day's backup is over as well, before the first rows come.
    if (looking() === null && !restoreUnfinished(storage)) await host.step(now);
    return null;
  }

  async function step(now: number): Promise<number | null> {
    if (taking !== null) return taking;
    if (due(now) > now) return null;
    taking = take(now);
    try {
      return await taking;
    } finally {
      taking = null;
    }
  }

  function report(now: number): OwnReport {
    const { backup, copy, job } = host.report(now);
    const last = looking();
    // What a look in Dropbox failed with is the second copy's to say.
    const code = last?.place === 'dropbox' ? last.code : null;
    return {
      backup,
      copy: copy === null || code === null ? copy : { ...copy, status: 'failed', code },
      ...(job === undefined ? {} : { job }),
    };
  }

  return {
    due,
    step,
    report,
    standing() {
      if (restoreUnfinished(storage)) return 'restoring';
      const last = looking();
      if (last === null) return 'open';
      if (!connected()) return 'unconnected';
      return last.code === null ? 'restoring' : 'stuck';
    },
    async connected(now) {
      await taking?.catch(() => null);
      if (bucket === undefined || restoreUnfinished(storage) || !storeIsEmpty(storage.sql)) return;
      // Whatever an earlier connection was found to hold says nothing of this one.
      storage.kv.delete(SETTLED_KEY);
      storage.kv.delete(PULL_KEY);
      await step(now);
      if (look().done === false) await step(now);
    },
    async start(named, now) {
      const started = await startRestore(storage, bucket, named, now);
      if (started.ok) put({ done: true });
      return started;
    },
    status(now) {
      const { backup, copy } = report(now);
      const restore = restoreState(storage);
      return backupStatusView(backup, {
        restore: restore === undefined ? null : restoreView(restore, restoreProgress(restore)),
        second_copy: copy === null ? null : secondCopyView(copy, copyStale(copy, now, BACKUP_STALE_MS)),
      });
    },
  };
}
