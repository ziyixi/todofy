/**
 * The second copy of the links app's newest complete backup (../../docs/backup.md "Second copy"): from `links-backups`
 * into the links app's Dropbox namespace `links-copies` through Storage's BackupObjects (binding BACKUP_COPIES,
 * @ziyixi/backup-copy). A copy is the parts its manifest names, table by table, and the manifest last, each under its
 * key in the bucket. The LinksBackup object's Alarm takes a copy step after its backup step (backup-alarm.ts), never
 * while a backup job runs: the copy reads state.json for the newest backup and whether a job runs only when the binding
 * is there. The copy's state is the object's key `second_copy`, beside its run ledger: never in D1 or the bucket, so no
 * backup holds it. Without the binding nothing is copied or read, and Ops hears nothing.
 */
import {
  copyDue,
  copyFacts,
  copyOps,
  familyParts,
  manifestJson,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
  type CopyKv,
  type Newest,
  type SourceObject,
} from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_FORMAT, BACKUP_ROOT, BACKUP_STALE_MS, LATEST } from './backup-runner.ts';

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUPS?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

/** A complete backup's objects before its manifest (its tables' parts in order), or what is wrong with it. */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const links = manifestJson(manifest, BACKUP_FORMAT)?.links;
  return familyParts(
    typeof links === 'object' && links !== null ? (links as { tables?: unknown }).tables : undefined,
    prefix,
  );
}

function deps(env: CopyEnv, kv: CopyKv, newest: Newest | null): CopyDeps {
  return {
    kv,
    copies: env.BACKUP_COPIES,
    source: { bucket: env.BACKUPS, objects: copyObjects, pullRoot: BACKUP_ROOT, pullLatest: LATEST },
    newest,
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a backup job runs. */
export function runSecondCopy(
  env: CopyEnv,
  kv: CopyKv,
  newest: Newest | null,
  now: number,
  held: boolean,
): Promise<number> {
  return runCopy(deps(env, kv, newest), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(env: CopyEnv, kv: CopyKv, newest: Newest | null, held: boolean): number {
  return copyDue(deps(env, kv, newest), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(env: CopyEnv, kv: CopyKv, newest: Newest | null): CopyFacts {
  return copyFacts(deps(env, kv, newest));
}

/**
 * Ops' view (ops-status.ts): the counters second_copy_at_ms and second_copy_backup_at_ms, and the warnings
 * second_copy_failed and second_copy_stale (the copied backup older than backup_stale's three days). Nothing when not
 * configured.
 */
export function secondCopyOps(facts: CopyFacts | null, now: number) {
  if (facts === null) return { counters: {}, signals: [] };
  const { counters, warnings } = copyOps(facts, now, BACKUP_STALE_MS);
  return {
    counters,
    signals: warnings.map((warning) => ({ code: warning.code, severity: Severity.WARNING, metrics: warning.metrics })),
  };
}
