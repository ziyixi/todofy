/**
 * contracts/ops-v1 for this app (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops the owner's page, and no
 * assistant needs it), maintenance_mode (critical: a restore is unfinished), memory_unread (warning: assistants read the
 * memory before, and none has for days, so what connects them is broken) and the backup's and its second copy's. No
 * memory, topic or count of them leaves the app.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { addDays, ownerDay } from './days.ts';
import { UNREAD_DAYS } from './limits.ts';

/** What MemoryState knows of itself. */
export interface StateReport extends StoreReport {
  /** The last day an assistant or a scheduled run read the memory (the owner's), or null before the first. */
  readonly readDay: string | null;
}

export interface AppFacts extends StateReport {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const unread = facts.readDay !== null && facts.readDay < addDays(ownerDay(now), -UNREAD_DAYS);
  const signals = [
    ...(facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})]),
    ...(unread ? [statusSignal('memory_unread', Severity.WARNING, {})] : []),
  ];
  return writeStatus({ app: 'memory', now, host: facts.host, capabilities: [], knownModes: { maintenance } }, () => ({
    modes: { maintenance },
    ...joinParts({ signals }, storeReport(facts, now)),
  }));
}
