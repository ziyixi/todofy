/**
 * contracts/ops-v1 for Storage (proto/ops/v1/ops.proto): the status the `Ops` entrypoint (ops.ts) answers, built from
 * StorageState's own facts (state.ts) and written by ops-kit's `writeStatus`, which keeps the contract's rules. Kept free
 * of `cloudflare:workers` so Node tests import it.
 *
 * Signals: maintenance_mode (critical, while a restore is unfinished or looked for: every request is refused),
 * backup_stale and backup_failed (backup.ts), second_copy_failed, second_copy_stale and second_copy_missing (warning, its
 * own backup's second copy: @ziyixi/backup-copy), provider_not_connected (warning), the newest provider error while it still occurs (newer
 * than the last success, or for a full Dropbox the last successful write): provider_connection_invalid and
 * provider_insufficient_space (critical), provider_unavailable (info: a rate limit or outage that usually passes) and
 * provider_error (warning, any other reason), quota_warning (warning, from 80% of the quota) and quota_exceeded
 * (critical, at the quota: tier-B writes are refused), scan_stale (warning: no object scan set the namespace totals
 * for SCAN_STALE_SIGNAL_MS while Dropbox is connected), and restore_drill_failed and restore_drill_stale (warning,
 * drill.ts with Storage's own drill from restore.ts; metrics `apps`, `app_<app>`, `reason_<reason>`), vps_backup_stale (warning, vps-backup.ts; metric `has_backup`),
 * vps_copy_stale (warning, vps-copy.ts), code_backup_stale and code_drill_stale (warning, code-backup.ts; metrics
 * `has_backup`, `has_drill`), copy_retention_failed (warning, copy-retention.ts: a second copy's rolling retention
 * keeps failing; metric `namespaces`) and machine_auth_refused (warning, refusals.ts: many refused application keys in
 * a UTC day; metric `refused`). Counters: total_bytes, tier_a_bytes, tier_b_bytes, namespace_count, quota_limit_bytes,
 * backup_age_seconds, restore_drill_passed_apps, restore_drill_failed_apps, `drill_<app>_age_hours` per app,
 * vps_backup_age_hours, vps_copy_age_hours, kv_backup_age_hours, kv_copy_age_hours, code_backup_age_hours,
 * code_drill_age_hours, second_copy_at_ms and machine_refused_today.
 */
import { copySignals, type CopyFacts } from '@ziyixi/backup-copy';
import { joinParts, writeStatus, type SignalFacts, type StatusPart } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type { JobReport } from '@ziyixi/worker-jobs';
import { BACKUP_STALE_MS, backupOps, type BackupFacts } from './backup.ts';
import { codeOps, type CodeBackupState } from './code-backup.ts';
import { retentionOps, type RetentionState } from './copy-retention.ts';
import { drillOps, type DrillState, type OwnDrill } from './drill.ts';
import type { ProviderError } from './dropbox.ts';
import type { QuotaFacts } from './quota.ts';
import { refusedOps, type RefusedState } from './refusals.ts';
import { kvOps, type KvBackupState } from './kv-backup.ts';
import { kvCopyOps, type KvCopyState } from './kv-copy.ts';
import { vpsOps, type VpsBackupState } from './vps-backup.ts';
import { copyOps, type VpsCopyState } from './vps-copy.ts';

/** scan_stale: no scan set the namespace totals for this long (a week); one repeats by itself a day earlier (scan.ts). */
export const SCAN_STALE_SIGNAL_MS = 7 * 86_400_000;
/** What Ops reports Storage supports. */
export const STORAGE_CAPABILITIES = ['op_catalog'] as const;

export interface StatusFacts {
  /** The store is being restored, or looks for what to restore: it serves nobody. */
  readonly restoring: boolean;
  readonly backup: BackupFacts | null;
  /** The second copy of its own backup (own-backup.ts); null without the bucket. */
  readonly copy: CopyFacts | null;
  /** The daily backup's record; absent without the bucket. */
  readonly job?: JobReport;
  readonly connected: boolean;
  readonly providerError: ProviderError | null;
  /** Milliseconds; 0 when none. */
  readonly lastSuccess: number;
  readonly lastWriteSuccess: number;
  readonly quota: QuotaFacts;
  /**
   * The restore drills of the copies (drill.ts) and Storage's own (`own`, restore.ts: null before its first, absent
   * without the bucket); absent while the drills are off.
   */
  readonly drill?: {
    readonly state: DrillState | null;
    readonly apps: readonly string[];
    readonly own?: OwnDrill | null;
  };
  /** Refused application keys by UTC day (refusals.ts); absent, none counted. */
  readonly refused?: RefusedState | null;
  /** The VPS backup job's copies (vps-backup.ts); absent without its key. */
  readonly vps?: VpsBackupState | null;
  /** The second copy of the VPS's backups (vps-copy.ts); absent without the key or the bucket. */
  readonly vpsCopy?: VpsCopyState | null;
  /** The KV store's backups (kv-backup.ts); absent without its key. */
  readonly kv?: KvBackupState | null;
  /** The second copy of the KV store's backups (kv-copy.ts); absent without the key or the bucket. */
  readonly kvCopy?: KvCopyState | null;
  /** The code backup's runs and drills (code-backup.ts); absent without its key. */
  readonly code?: CodeBackupState | null;
  /** Rolling retention of the second copies Storage plans (copy-retention.ts); absent when it plans none. */
  readonly retention?: RetentionState | null;
}

const PROVIDER: Readonly<Record<string, SignalFacts>> = {
  CONNECTION_INVALID: { code: 'provider_connection_invalid', severity: Severity.CRITICAL },
  INSUFFICIENT_SPACE: { code: 'provider_insufficient_space', severity: Severity.CRITICAL },
  UNAVAILABLE: { code: 'provider_unavailable', severity: Severity.INFO },
};

/** The newest provider error, while it still occurs. */
function providerSignal(facts: StatusFacts, now: number): SignalFacts | null {
  const error = facts.providerError;
  if (!facts.connected || error === null) return null;
  // A full Dropbox still answers reads, so only a later successful write shows that space was freed.
  const since = error.reason === 'INSUFFICIENT_SPACE' ? facts.lastWriteSuccess : facts.lastSuccess;
  if (error.time < since) return null;
  return {
    ...(PROVIDER[error.reason] ?? { code: 'provider_error', severity: Severity.WARNING }),
    metrics: { age_seconds: Math.max(Math.floor((now - error.time) / 1000), 0) },
  };
}

/**
 * Refused keys' counters and signals, then the drill's, the VPS's, the KV store's, the code backup's and the rolling
 * retention's when known.
 */
function optionalOps(facts: StatusFacts, now: number): StatusPart[] {
  const parts: StatusPart[] = [];
  if (facts.drill !== undefined) parts.push(drillOps(facts.drill.state, facts.drill.apps, now, facts.drill.own));
  parts.push(refusedOps(facts.refused ?? null, now));
  if (facts.vps !== undefined) parts.push(vpsOps(facts.vps, now));
  if (facts.vpsCopy !== undefined) parts.push(copyOps(facts.vpsCopy, facts.vps?.at ?? null, now));
  if (facts.kv !== undefined) parts.push(kvOps(facts.kv, now));
  if (facts.kvCopy !== undefined) parts.push(kvCopyOps(facts.kvCopy, facts.kv?.at ?? null, now));
  if (facts.code !== undefined) parts.push(codeOps(facts.code, now));
  if (facts.retention !== undefined) parts.push(retentionOps(facts.retention));
  return parts;
}

/** The quota over or near its limit, and, while connected, a reconciling scan that is too old or never ran. */
function quotaSignals(quota: StatusFacts['quota'], connected: boolean, now: number): SignalFacts[] {
  const signals: SignalFacts[] = [];
  const quotaMetrics = { used_bytes: quota.used, limit_bytes: quota.limit };
  if (quota.state === 'exceeded')
    signals.push({ code: 'quota_exceeded', severity: Severity.CRITICAL, metrics: quotaMetrics });
  if (quota.state === 'warning')
    signals.push({ code: 'quota_warning', severity: Severity.WARNING, metrics: quotaMetrics });
  if (connected && now - quota.reconciled > SCAN_STALE_SIGNAL_MS)
    signals.push({
      code: 'scan_stale',
      severity: Severity.WARNING,
      metrics:
        quota.reconciled === 0
          ? { has_scan: 0 }
          : { age_hours: Math.floor((now - quota.reconciled) / 3_600_000), has_scan: 1 },
    });
  return signals;
}

/** What Storage's store and its Dropbox connection say, without its backups and copies. */
function ownPart(facts: StatusFacts, now: number): StatusPart {
  const { connected, quota, restoring } = facts;
  const provider = providerSignal(facts, now);
  return {
    signals: [
      ...(restoring ? [{ code: 'maintenance_mode', severity: Severity.CRITICAL }] : []),
      ...(connected ? [] : [{ code: 'provider_not_connected', severity: Severity.WARNING }]),
      ...(provider === null ? [] : [provider]),
      ...quotaSignals(quota, connected, now),
    ],
    counters: {
      total_bytes: quota.used,
      tier_a_bytes: quota.tierBytes.a,
      tier_b_bytes: quota.tierBytes.b,
      namespace_count: quota.namespaces,
      quota_limit_bytes: quota.limit,
    },
  };
}

/**
 * Its own backup and that one's second copy, whose backup's time stays out of the counters: ops-v1 allows 32, and the
 * drills' ages take what is left (drill.ts MAX_APP_COUNTERS).
 */
function backupParts(facts: StatusFacts, now: number): StatusPart[] {
  const { counters, signals } = copySignals(facts.copy, now, BACKUP_STALE_MS, Severity.WARNING);
  const at = counters.second_copy_at_ms;
  return [backupOps(facts.backup, now), { signals, counters: at === undefined ? {} : { second_copy_at_ms: at } }];
}

/** The status; when StorageState's facts cannot be read, down with status_unavailable and nothing else. */
export function storageStatus(host: string | null, read: () => StatusFacts, now = Date.now()): wire.OpsStatus {
  const frame = {
    app: 'storage',
    now,
    host,
    milliseconds: true,
    capabilities: STORAGE_CAPABILITIES,
    knownModes: { maintenance: false },
  };
  return writeStatus(frame, () => {
    const facts = read();
    return {
      modes: { maintenance: facts.restoring },
      down: facts.restoring,
      ...joinParts(ownPart(facts, now), ...backupParts(facts, now), ...optionalOps(facts, now)),
      jobs: facts.job ? [facts.job] : [],
    };
  });
}
