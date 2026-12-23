/**
 * contracts/ops-v1 for money (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops every owner page),
 * maintenance_mode (critical: a restore is unfinished, or an older backup came too late for one), ledger_stale (warning:
 * the daily hand-over worked before and stopped) and the backup's and its second copy's (backup.ts). No amount, merchant, account or count of transactions
 * leaves the app: the only counters are the backup's times, and there is no guard.
 */
import { storeReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { feedStale } from './ledger.ts';
import type { StateReport } from './state.ts';

export interface AppFacts extends StateReport {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const signals = [
    ...(facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})]),
    ...(feedStale(facts.feedTime, now) ? [statusSignal('ledger_stale', Severity.WARNING, {})] : []),
  ];
  return writeStatus({ app: 'money', now, host: facts.host, capabilities: [], knownModes: { maintenance } }, () => ({
    modes: { maintenance },
    ...joinParts({ signals }, storeReport(facts, now)),
  }));
}
