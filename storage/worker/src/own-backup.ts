/**
 * Storage keeps the ordinary R2 backup and owner restore. An empty account with its own namespace first waits
 * for Dropbox, then checks for an off-site copy. Only a successful empty listing or a verified restore admits
 * writes. Neither an unavailable provider nor a damaged copy counts as an empty folder.
 */
import {
  copyDue,
  copyFacts,
  copyStale,
  PULL_KEY,
  runCopy,
  runPull,
  type BackupObjects,
  type CopyFacts,
  type PullState,
} from '@ziyixi/backup-copy';
import {
  backupStatusView,
  restoreView,
  secondCopyView,
  sqlBackup,
  sqlRestore,
  type BackupStatusView,
} from '@ziyixi/backup-kit';
import { backupHost, copyDeps } from '@ziyixi/backup-kit/host';
import { RESTORE_AGAIN_MS, SETTLED_KEY } from '@ziyixi/backup-kit/store';
import type { JobReport } from '@ziyixi/worker-jobs';
import { BACKUP_STALE_MS, backupJob, type BackupFacts, type BackupStorage } from './backup.ts';
import { checkCopy, exportCopy } from './copy-source.ts';
import {
  restoreProgress,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startRestore,
  type StartedRestore,
} from './restore.ts';

export const LOOK_RETRY_MS = 60_000;
export type Standing = 'open' | 'unconnected' | 'restoring' | 'stuck';
type Look = { done: true; automatic: boolean } | { done: false; again: number; code: string | null };
type Copies = Required<BackupObjects>;
interface Config {
  readonly bucket: R2Bucket | undefined;
  readonly copies: Copies | undefined;
  readonly connected: () => boolean;
}

interface OwnReport {
  readonly backup: BackupFacts | null;
  readonly copy: CopyFacts | null;
  readonly job?: JobReport;
}
export interface OwnBackup {
  standing(): Standing;
  due(now: number): number;
  step(now: number): Promise<number | null>;
  connected(now: number): Promise<void>;
  start(named: string, now: number): Promise<StartedRestore>;
  report(now: number): OwnReport;
  status(now: number): BackupStatusView;
}

// A copy holds only these settings. The fresh connection, its pending state and its cursor key never participate
// in an automatic restore. The R2-only owner route keeps its original empty-store and verification rules.
const copyJob = sqlBackup({
  ...backupJob.config,
  rowFilters: { metadata: "key IN ('failure_sequence','quota_limit','quota_reconciled')" },
});
/**
 * The restore drill's scratch object (drill.ts) loads tables without a primary key, which a read by key refuses. One that
 * starts again in the middle of a drill holds some: it is not empty and no store to bring back.
 */
const DRILL_TABLE = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name GLOB 'drill_t[0-9]*' LIMIT 1";
const isEmpty = (sql: SqlStorage) => sql.exec(DRILL_TABLE).toArray().length === 0 && copyJob.storeIsEmpty(sql);
const fromCopy = sqlRestore(copyJob, {
  verify(sql) {
    const invalid = sql
      .exec("SELECT 1 FROM clients WHERE revoked <> 1 OR token_sha256 <> 'disabled:' || id LIMIT 1")
      .toArray();
    if (invalid.length) throw new Error('copy_invalid');
    return [];
  },
});

function statusOf(storage: BackupStorage, { backup, copy }: OwnReport, now: number): BackupStatusView {
  const restore = restoreState(storage);
  return backupStatusView(backup, {
    restore: restore === undefined ? null : restoreView(restore, restoreProgress(restore)),
    second_copy: copy === null ? null : secondCopyView(copy, copyStale(copy, now, BACKUP_STALE_MS)),
  });
}

export function ownBackup(storage: BackupStorage, { bucket, copies, connected }: Config): OwnBackup {
  const { kv } = storage;
  const host = backupHost(storage, { bucket, job: backupJob });
  const exporting = () => exportCopy(storage, bucket, copies);
  const look = () => kv.get<Look>(SETTLED_KEY);
  const put = (value: Look) => {
    kv.put(SETTLED_KEY, value);
  };
  // An already populated installation needs no empty-store probe on every application request.
  if (bucket && copies && !look() && !isEmpty(storage.sql)) put({ done: true, automatic: false });
  const automatic = () => {
    const saved = look();
    return saved?.done === true && saved.automatic;
  };
  const looking = () => {
    if (!bucket || !copies) return null;
    const saved = look();
    if (saved?.done || !isEmpty(storage.sql)) return null;
    return saved ?? { done: false, again: 0, code: null };
  };
  let taking = false;

  function standing(): Standing {
    if (restoreUnfinished(storage)) return 'restoring';
    const pending = looking();
    if (!pending) return 'open';
    if (!connected()) return 'unconnected';
    return taking || pending.code === null ? 'restoring' : 'stuck';
  }

  async function find(now: number): Promise<void> {
    if (!bucket || !copies) return;
    try {
      const deps = copyDeps(storage, { job: backupJob, bucket, copies });
      // A pull must not change the pointer that selects the owner's R2 backup.
      const { pullLatest: _, ...source } = deps.source;
      const { next } = await runPull({ ...deps, source }, now);
      const pull = kv.get<PullState>(PULL_KEY);
      if (pull?.phase !== 'done') {
        put({ done: false, again: next, code: pull?.outcome ?? null });
        return;
      }
      if (pull.outcome === 'none') {
        put({ done: true, automatic: false });
        return;
      }
      if ((pull.outcome === 'present' || pull.outcome === 'pulled') && pull.prefix) {
        await checkCopy(storage, bucket, pull.prefix);
        const started = await fromCopy.startRestore(storage, bucket, pull.prefix, now);
        if (started.ok) {
          put({ done: true, automatic: true });
          return;
        }
        throw new Error('copy_invalid');
      }
      // The SDK already tried older complete copies. A later listing can find a repaired one.
      kv.delete(PULL_KEY);
      put({ done: false, again: now + RESTORE_AGAIN_MS, code: pull.outcome ?? 'storage_error' });
    } catch (error) {
      const invalid = error instanceof Error && error.message === 'copy_invalid';
      kv.delete(PULL_KEY);
      put({ done: false, again: now + LOOK_RETRY_MS, code: invalid ? 'manifest_invalid' : 'storage_error' });
    }
  }

  function due(now: number): number {
    const restore = restoreState(storage);
    if (restore?.phase === 'running') return now;
    if (restore?.phase === 'failed') return automatic() ? (restore.finished_at ?? now) + RESTORE_AGAIN_MS : Infinity;
    const pending = looking();
    if (pending) return connected() ? pending.again : Infinity;
    const deps = exporting();
    return Math.min(host.due(), copyDue(deps, host.report().backup?.status === 'running'));
  }

  async function step(now: number): Promise<number | null> {
    if (taking || due(now) > now) return null;
    taking = true;
    try {
      if (restoreUnfinished(storage)) {
        if (!automatic()) return await restoreStep(storage, bucket, now);
        const state = restoreState(storage);
        if (state?.phase === 'failed') {
          const resumed = await fromCopy.startRestore(storage, bucket, state.backup, now);
          if (!resumed.ok) return now + RESTORE_AGAIN_MS;
        }
        return await fromCopy.restoreStep(storage, bucket, now);
      }
      if (looking()) await find(now);
      else if (host.due() <= now) await host.step(now);
      else await runCopy(exporting(), now);
      return null;
    } finally {
      taking = false;
    }
  }

  function report(now: number): OwnReport {
    const { backup, job } = host.report(now);
    const copy = bucket && copies ? copyFacts(exporting()) : null;
    const code = looking()?.code;
    return {
      backup,
      copy: copy && code ? { ...copy, status: 'failed', code } : copy,
      ...(job === undefined ? {} : { job }),
    };
  }

  return {
    standing,
    due,
    step,
    report,
    async connected(now) {
      if (!bucket || !copies || restoreUnfinished(storage) || !isEmpty(storage.sql)) return;
      kv.delete(SETTLED_KEY);
      kv.delete(PULL_KEY);
      await step(now);
    },
    async start(named, now) {
      if (taking) return { ok: false, code: 'restore_running' };
      const started = await startRestore(storage, bucket, named, now);
      if (started.ok && !automatic()) put({ done: true, automatic: false });
      return started;
    },
    status: (now) => statusOf(storage, report(now), now),
  };
}
