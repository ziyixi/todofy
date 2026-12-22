/**
 * contracts/ops-v1 for this app (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops the owner's page, and no
 * program needs it), maintenance_mode (critical: a restore is unfinished) and the backup's and its second copy's. The
 * numbers are how many programs there are and how many calls they made in a day; which ones, and what they called, stays
 * in the app.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';

/** What ApiState knows of itself. */
export interface StateReport extends StoreReport {
  readonly programs: number;
  /** The calls of the last 24 hours. */
  readonly calls: number;
}

export interface AppFacts extends StateReport {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const signals = facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})];
  const counters = { programs: facts.programs, calls_24h: facts.calls };
  return writeStatus({ app: 'api', now, host: facts.host, capabilities: [], knownModes: { maintenance } }, () => ({
    modes: { maintenance },
    ...joinParts({ counters, signals }, storeReport(facts, now)),
  }));
}
