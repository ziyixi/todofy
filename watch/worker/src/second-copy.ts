/**
 * The second copy of Watch's newest complete backup (../../docs/backup.md "Second copy"): from `watch-backups` into
 * Watch's Dropbox namespace `watch-copies` through Storage's BackupObjects (binding BACKUP_COPIES, @ziyixi/backup-copy).
 * A copy is the parts its manifest names, table by table, then the evidence copies it names under `evidence/`, and the
 * manifest last, each under its key in the bucket. An evidence copy is keyed by its own key, which never names two
 * contents, so it is copied once: one the last complete copy's manifest named is already there and is skipped, so a day
 * costs only its new evidence. WatchState's alarm takes a copy step when one is due and neither a restore nor a backup
 * step is (state.ts `step`), so it never runs while a backup job or a restore does. The copy's state is the object's
 * key-value key `second_copy`, outside every table a backup holds. Without the binding nothing is copied and Ops hears
 * nothing.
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
  type SourceObject,
} from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { BACKUP_FORMAT, BACKUP_ROOT, BACKUP_STALE_MS, EVIDENCE_ROOT, LATEST, backupFacts } from './backup.ts';
import type { Store } from './store.ts';

/** The bindings the copy reads. */
export interface CopyEnv {
  readonly BACKUPS?: R2Bucket;
  readonly BACKUP_COPIES?: BackupObjects;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The evidence copies a manifest names, each under EVIDENCE_ROOT; none in one without them, null when malformed. */
function evidence(manifest: Record<string, unknown>): SourceObject[] | null {
  const section = manifest.evidence;
  if (section === undefined) return [];
  if (!isRecord(section) || section.root !== EVIDENCE_ROOT || !Array.isArray(section.objects)) return null;
  const objects: SourceObject[] = [];
  for (const object of section.objects as unknown[]) {
    if (!isRecord(object) || typeof object.key !== 'string' || !isCount(object.bytes)) return null;
    objects.push({ key: EVIDENCE_ROOT + object.key, bytes: object.bytes, shared: true });
  }
  return objects;
}

/** A complete backup's objects before its manifest: its tables' parts, then its evidence copies; or what is wrong. */
export function copyObjects(manifest: string, prefix: string): SourceObject[] | string {
  const value = manifestJson(manifest, BACKUP_FORMAT);
  const parts = familyParts(value?.tables, prefix);
  if (value === null || typeof parts === 'string') return 'manifest_invalid';
  const copies = evidence(value);
  return copies === null ? 'manifest_invalid' : [...parts, ...copies];
}

/** The evidence keys a manifest names: in a later copy, those are there already. */
export function sharedEvidence(manifest: string): ReadonlySet<string> {
  const value = manifestJson(manifest, BACKUP_FORMAT);
  return new Set((value === null ? null : evidence(value))?.map((object) => object.key) ?? []);
}

function deps(env: CopyEnv, kv: CopyKv, store: Store): CopyDeps {
  const backup = backupFacts(store);
  const newest =
    backup.last_key !== '' && backup.last_backup_at !== null
      ? { prefix: backup.last_key, backup_at: backup.last_backup_at }
      : null;
  return {
    kv,
    copies: env.BACKUP_COPIES,
    source: {
      bucket: env.BACKUPS,
      objects: copyObjects,
      shared: sharedEvidence,
      pullRoot: BACKUP_ROOT,
      pullLatest: LATEST,
    },
    newest,
  };
}

/** One copy step due at `now`; answers when the next is due. `held`: a backup job or a restore runs. */
export function runSecondCopy(env: CopyEnv, kv: CopyKv, store: Store, now: number, held: boolean): Promise<number> {
  return runCopy(deps(env, kv, store), now, held);
}

/** When the next copy step is due: Infinity without the binding, while `held`, or with nothing to copy. */
export function secondCopyDue(env: CopyEnv, kv: CopyKv, store: Store, held: boolean): number {
  return copyDue(deps(env, kv, store), held);
}

/** The status's view: not_configured without the binding. */
export function secondCopyFacts(env: CopyEnv, kv: CopyKv, store: Store): CopyFacts {
  return copyFacts(deps(env, kv, store));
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

/** `second_copy_stale` at `now` (secondCopyOps' warning): what the backup status (GetBackupStatus) says of the copy. */
export function secondCopyStale(facts: CopyFacts, now: number): boolean {
  return copyOps(facts, now, BACKUP_STALE_MS).warnings.some((warning) => warning.code === 'second_copy_stale');
}
