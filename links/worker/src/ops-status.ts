/**
 * The links app's ops-v1 status (contracts/ops-v1), from what ops.ts read: whether the database answered and the
 * daily backup's facts (backup-runner.ts). Counters: database_ready and, once a backup is complete,
 * backup_age_seconds; signals backup_stale (critical) and backup_failed (warning), critical first; and its second
 * copy's (second-copy.ts) counters and warnings. No key, target or
 * count of links: the status carries no content. No guard and no mode besides maintenance (always false). Capability
 * `op_catalog`: the Ops entrypoint also answers ops.catalog.v1 (ops-catalog.ts), the database answering or not.
 */
import { create } from '@ziyixi/proto/protobuf';
import { GuardLevel, Health, OpsStatusSchema, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { toWire } from '@ziyixi/proto/wire-json';
import type { CopyFacts } from '@ziyixi/backup-copy';
import { backupOps, type BackupFacts } from './backup-runner.ts';
import { secondCopyOps } from './second-copy.ts';

export interface StatusInput {
  now: number;
  /** The public host, or null when PUBLIC_HOST is not a plain host name. */
  host: string | null;
  /** Whether D1 answered: without it the app is down. */
  database: boolean;
  /** The backup's facts; null without the bucket (local dev). */
  backup: BackupFacts | null;
  /** Its second copy's facts (second-copy.ts); null or not_configured: nothing reported. */
  copy?: CopyFacts | null;
}

/** What this release supports (contracts/ops-v1 `capabilities`): operation runs, no guard. */
export const LINKS_CAPABILITIES = ['op_catalog'] as const;

/** Signals come critical first, then by code (ops-v1). */
const rank = (severity: Severity) => (severity === Severity.CRITICAL ? 0 : severity === Severity.WARNING ? 1 : 2);

export function linksStatus({ now, host, database, backup, copy = null }: StatusInput): wire.OpsStatus {
  const base = {
    version: 'ops-v1',
    app: 'links',
    generatedAt: new Date(now).toISOString(),
    modes: { maintenance: false },
    guard: { level: GuardLevel.NORMAL },
    capabilities: [...LINKS_CAPABILITIES],
    ...(host ? { uiUrl: `https://${host}/_/` } : {}),
  };
  if (!database)
    return toWire(
      OpsStatusSchema,
      create(OpsStatusSchema, {
        ...base,
        health: Health.DOWN,
        counters: {},
        signals: [{ code: 'status_unavailable', severity: Severity.CRITICAL }],
      }),
    );
  const facts = backupOps(backup, now);
  const copies = secondCopyOps(copy, now);
  const signals = [...facts.signals, ...copies.signals].sort(
    (a, b) => rank(a.severity) - rank(b.severity) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  );
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      ...base,
      health: signals.some((signal) => signal.severity !== Severity.INFO) ? Health.DEGRADED : Health.OK,
      signals,
      counters: { database_ready: 1, ...facts.counters, ...copies.counters },
      ...(facts.lastBackupAt ? { lastBackupAt: facts.lastBackupAt } : {}),
    }),
  );
}
