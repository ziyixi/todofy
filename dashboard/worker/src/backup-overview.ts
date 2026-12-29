/**
 * What the owner API says of each backup Home can see (dashboard.ui.v1 BackupOverview; docs/backup.md "The backup
 * overview"), each as common.backup.v1's BackupStatus: Home's own as its GetBackupStatus answers it, without the
 * restore, and each ops-v1 app's as its last status reported it, through what contracts/ops-v1 names: `last_backup_at`,
 * the second copy's counters `second_copy_at_ms` and `second_copy_backup_at_ms` and warnings `second_copy_failed`,
 * `second_copy_missing` and `second_copy_stale`, the verification's counters `backup_verify_at_ms`, `backup_verify_ok`
 * and `backup_verify_backup_at_ms` and warning `backup_verify_failed`. Nothing is inferred: what an app does not report
 * is left out (an app's job `state` too: ops-v1 says it with signals, which the UI reads from the status). Pure
 * functions: the caller reads one status document per ops_v1 entry and HomeState's KV, and calls nothing.
 */
import { wireTime } from '@ziyixi/backup-kit';
import type { BackupStatus, BackupVerification, SecondCopy } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { AppBackup, BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type { StatusDoc } from './docs.ts';
import type { RegistryDef } from './registry-types.ts';
import { isoOrNull } from './time.ts';

/** The latest instant a Date holds (ECMAScript's time value range). */
const MAX_TIME_MS = 8.64e15;

/** A counter's epoch milliseconds as a Timestamp; null when it is absent or no instant. */
function timeOf(value: number | undefined): string | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_MS
    ? wireTime(value)
    : null;
}

/** ops-v1's `last_backup_at` (whole seconds or milliseconds) as the wire profile writes a Timestamp; null when none. */
function lastBackupTime(value: string | null | undefined): string | null {
  const ms = value === null || value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(ms) ? timeOf(ms) : null;
}

/** An app's second copy as its status reports it; null when it reports none of it. */
function appSecondCopy(status: OpsStatus): SecondCopy | null {
  const signal = (code: string) => status.signals.find((entry) => entry.code === code);
  const failed = signal('second_copy_failed');
  const missing = signal('second_copy_missing');
  const stale = signal('second_copy_stale') !== undefined;
  const copyTime = timeOf(status.counters.second_copy_at_ms);
  const backupTime = copyTime === null ? null : timeOf(status.counters.second_copy_backup_at_ms);
  if (failed === undefined && missing === undefined && !stale && copyTime === null) return null;
  return {
    ...(copyTime === null ? {} : { copy_time: copyTime }),
    ...(backupTime === null ? {} : { backup_time: backupTime }),
    // The metric is the job's code; an app that names none still failed.
    ...(failed === undefined ? {} : { error_code: Object.keys(failed.metrics)[0] ?? 'unknown' }),
    ...(stale ? { stale } : {}),
    // The metric is how many; a warning without it still says that some are.
    ...(missing === undefined ? {} : { missing_file_count: missing.metrics.copy_missing ?? 1 }),
  };
}

/** An app's newest verification as its status reports it; null when it reports none. */
function appVerification(status: OpsStatus): BackupVerification | null {
  const endTime = timeOf(status.counters.backup_verify_at_ms);
  const backupTime = timeOf(status.counters.backup_verify_backup_at_ms);
  if (endTime === null || backupTime === null) return null;
  const failed =
    status.counters.backup_verify_ok !== 1 || status.signals.some((signal) => signal.code === 'backup_verify_failed');
  return { result: failed ? 'failed' : 'passed', end_time: endTime, backup_time: backupTime };
}

/** An app's backup as its status reports it. */
function appStatus(status: OpsStatus): BackupStatus {
  const last = lastBackupTime(status.last_backup_at);
  const copy = appSecondCopy(status);
  const verification = appVerification(status);
  return {
    name: 'backupStatus',
    ...(last === null ? {} : { last_backup_time: last }),
    ...(copy === null ? {} : { second_copy: copy }),
    ...(verification === null ? {} : { verification }),
  };
}

/** An ops-v1 app's backup from its stored status (docs.ts StatusDoc); without one before its first answer. */
export function appBackup(entry: string, doc: StatusDoc | undefined): AppBackup {
  const status = doc?.status ?? null;
  return { entry, status_at: isoOrNull(doc?.status_at), ...(status === null ? {} : { backup: appStatus(status) }) };
}

/**
 * The overview: Home's own (`home`, its registry entry of status `self`) and every ops_v1 entry's, and every public_http
 * entry's whose probe answers an OpsStatus (`body: 'ops_v1'`), in the registry's order, each from its stored status in
 * `statuses` (by entry id); Home's own is `home`, its BackupStatus without the restore.
 */
export function backupOverview(
  registry: RegistryDef,
  statuses: Readonly<Record<string, StatusDoc>>,
  home: BackupStatus,
): BackupOverview {
  const apps = registry.entries.flatMap((entry): AppBackup[] => {
    if (entry.status.type === 'self') return [{ entry: entry.id, status_at: null, backup: home }];
    const reported =
      entry.status.type === 'ops_v1' || (entry.status.type === 'public_http' && entry.status.body === 'ops_v1');
    return reported ? [appBackup(entry.id, statuses[entry.id])] : [];
  });
  return { name: 'backupOverview', apps };
}
