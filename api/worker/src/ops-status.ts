/**
 * contracts/ops-v1 for this app (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each a [[signals]] card of app.toml: access_not_configured (it stops the owner's page, and no
 * program needs it), maintenance_mode (a restore is unfinished) and the backup's and its second copy's. The
 * numbers are how many programs there are and how many calls they made in a day; which ones, and what they called, stays
 * in the app.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { accessSignals, joinParts, writeStatus } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { SIGNALS } from './signals.ts';

/** What ApiState knows of itself. */
export interface StateReport extends StoreReport {
  readonly programs: number;
  /** The calls of the last 24 hours. */
  readonly calls: number;
}

export interface AppFacts extends StateReport {
  /** The settings that keep every owner request from being verified; none when it can be. */
  readonly accessProblems: readonly string[];
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const counters = { programs: facts.programs, calls_24h: facts.calls };
  return writeStatus(
    { app: 'api', cards: SIGNALS, now, host: facts.host, capabilities: [], knownModes: { maintenance } },
    () => ({
      modes: { maintenance },
      ...joinParts({ counters, signals: accessSignals(facts.accessProblems) }, storeReport(facts, now)),
    }),
  );
}
