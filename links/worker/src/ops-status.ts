/**
 * The links app's ops-v1 status (contracts/ops-v1), from what ops.ts read: whether the database answered and the
 * daily backup's report (backup-object.ts). Counters: database_ready and, once a backup is complete,
 * backup_age_seconds; signals backup_stale and backup_failed; and its second copy's counters and
 * warnings. No key, target or count of links: the status carries no content. No guard and no mode besides maintenance:
 * the database waits for its backup (`maintenance_mode`), and owner and program APIs refuse calls.
 * The Ops entrypoint also answers ops.catalog.v1 (ops-catalog.ts), the database answering or not.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { joinParts, writeStatus } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { SIGNALS } from './signals.ts';

export interface StatusInput {
  now: number;
  /** The public host, or null when PUBLIC_HOST is not a plain host name. */
  host: string | null;
  /** Whether D1 answered: without it the app is down. */
  database: boolean;
  /** What the backup's object says; null without it (local dev). */
  report: StoreReport | null;
}

/** What this release supports (contracts/ops-v1 `capabilities`): operation runs, no guard. */
export const LINKS_CAPABILITIES = ['op_catalog'] as const;
const MODES = { maintenance: false };

export function linksStatus({ now, host, database, report }: StatusInput): wire.OpsStatus {
  const frame = {
    app: 'links',
    cards: SIGNALS,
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
    return {
      modes: { maintenance: report?.restoring ?? false },
      ...joinParts(ready, ...(report ? [storeReport(report, now)] : [])),
    };
  });
}
