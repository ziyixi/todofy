/**
 * The links app's ops-v1 status (contracts/ops-v1), from what ops.ts read: whether the database answered and the
 * daily backup's facts (backup-object.ts). Counters: database_ready and, once a backup is complete,
 * backup_age_seconds; signals backup_stale (critical) and backup_failed (warning); and its second copy's
 * (second-copy.ts) counters and warnings. No key, target or count of links: the status carries no content. No guard and
 * no mode besides maintenance (always false). Capability `op_catalog`: the Ops entrypoint also answers ops.catalog.v1
 * (ops-catalog.ts), the database answering or not.
 */
import type { CopyFacts } from '@ziyixi/backup-copy';
import { type BackupFacts, backupOps } from '@ziyixi/backup-kit';
import { joinParts, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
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
const MODES = { maintenance: false };
const SEVERITY = { critical: Severity.CRITICAL, warning: Severity.WARNING };

export function linksStatus({ now, host, database, backup, copy = null }: StatusInput): wire.OpsStatus {
  const frame = {
    app: 'links',
    now,
    host,
    uiPath: '/_/',
    milliseconds: true,
    capabilities: LINKS_CAPABILITIES,
    knownModes: MODES,
  };
  return writeStatus(frame, () => {
    if (!database) throw new Error('unavailable');
    const ready = { counters: { database_ready: 1 } };
    return { modes: MODES, ...joinParts(ready, backupOps(backup, now, SEVERITY), secondCopyOps(copy, now)) };
  });
}
