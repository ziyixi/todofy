/**
 * What the owner API says of each backup Home can see (dashboard.ui.v1 BackupOverview, and the second copy and the
 * verification in GetBackupStatus; docs/backup.md "The backup overview"): Home's own from HomeState's state, and each
 * ops-v1 app's as its last status reported it, through what contracts/ops-v1 names: `last_backup_at`, the second
 * copy's counters `second_copy_at_ms` and `second_copy_backup_at_ms` and warnings `second_copy_failed` and
 * `second_copy_stale`, the verification's counters `backup_verify_at_ms`, `backup_verify_ok` and
 * `backup_verify_backup_at_ms` and warning `backup_verify_failed`. Nothing is inferred: what an app does not report
 * is null. Pure functions: the caller reads one status document per ops_v1 entry and HomeState's KV, and calls nothing.
 */
import type { CopyFacts } from '@ziyixi/backup-copy';
import type { AppBackup, BackupOverview, BackupVerification, SecondCopy } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type { VerifyResult } from './backup-verify.ts';
import type { StatusDoc } from './docs.ts';
import type { RegistryDef } from './registry-types.ts';
import { secondCopyConditions } from './second-copy.ts';
import { iso, isoOrNull } from './time.ts';

/** The latest instant a Date holds (ECMAScript's time value range). */
const MAX_TIME_MS = 8.64e15;

/** A counter's epoch milliseconds as a Timestamp; null when it is absent or no instant. */
function timeOf(value: number | undefined): string | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_MS ? iso(value) : null;
}

/** Home's own second copy (second-copy.ts) at `now`. */
export function homeSecondCopy(facts: CopyFacts, now: number): SecondCopy {
  return {
    status: facts.status,
    copied_at: isoOrNull(facts.copied_at),
    backup_at: isoOrNull(facts.backup_at),
    failure: facts.code ?? '',
    stale: secondCopyConditions(facts, now).some((condition) => condition.code === 'second_copy_stale'),
  };
}

/** Home's newest verification that ended (backup-verify.ts), or null before one. */
export function homeVerification(result: VerifyResult | null | undefined): BackupVerification | null {
  if (result === null || result === undefined) return null;
  return { result: result.code === null ? 'passed' : 'failed', finished_at: iso(result.finished_at), backup_at: iso(result.backup_at) };
}

/** An app's second copy as its status reports it; null when it reports none of it. */
function appSecondCopy(status: OpsStatus): SecondCopy | null {
  const failed = status.signals.find((signal) => signal.code === 'second_copy_failed');
  const stale = status.signals.some((signal) => signal.code === 'second_copy_stale');
  const copiedAt = timeOf(status.counters.second_copy_at_ms);
  if (failed === undefined && !stale && copiedAt === null) return null;
  return {
    status: null,
    copied_at: copiedAt,
    backup_at: copiedAt === null ? null : timeOf(status.counters.second_copy_backup_at_ms),
    // The metric is the job's code; an app that names none still failed.
    failure: failed === undefined ? '' : Object.keys(failed.metrics)[0] ?? 'unknown',
    stale,
  };
}

/** An app's newest verification as its status reports it; null when it reports none. */
function appVerification(status: OpsStatus): BackupVerification | null {
  const finishedAt = timeOf(status.counters.backup_verify_at_ms);
  const backupAt = timeOf(status.counters.backup_verify_backup_at_ms);
  if (finishedAt === null || backupAt === null) return null;
  const failed = status.counters.backup_verify_ok !== 1 || status.signals.some((signal) => signal.code === 'backup_verify_failed');
  return { result: failed ? 'failed' : 'passed', finished_at: finishedAt, backup_at: backupAt };
}

/** An ops-v1 app's backup from its stored status (docs.ts StatusDoc); all null before its first answer. */
export function appBackup(entry: string, doc: StatusDoc | undefined): AppBackup {
  const status = doc?.status ?? null;
  return {
    entry,
    status_at: isoOrNull(doc?.status_at),
    last_backup_at: status?.last_backup_at ?? null,
    second_copy: status === null ? null : appSecondCopy(status),
    verification: status === null ? null : appVerification(status),
  };
}

/**
 * The overview: Home's own (`home`, its registry entry of status `self`) and every ops_v1 entry's, and every public_http
 * entry's whose probe answers an OpsStatus (`body: 'ops_v1'`), in the registry's order, each from its stored status in
 * `statuses` (by entry id).
 */
export function backupOverview(registry: RegistryDef, statuses: Readonly<Record<string, StatusDoc>>,
  home: Omit<AppBackup, 'entry' | 'status_at'>): BackupOverview {
  const apps = registry.entries.flatMap((entry): AppBackup[] => {
    if (entry.status.type === 'self') return [{ entry: entry.id, status_at: null, ...home }];
    const reported = entry.status.type === 'ops_v1' || (entry.status.type === 'public_http' && entry.status.body === 'ops_v1');
    return reported ? [appBackup(entry.id, statuses[entry.id])] : [];
  });
  return { name: 'backupOverview', apps };
}
