/**
 * contracts/ops-v1 for piano (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops every owner page),
 * maintenance_mode (critical: a restore is unfinished) and the backup's and its second copy's (backup.ts). The one number
 * is how many pieces there are; no title, composer or practice time leaves the app.
 */
import { storeReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type { StateReport } from './state.ts';

export interface AppFacts extends StateReport {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const signals = facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})];
  return writeStatus({ app: 'piano', now, host: facts.host, capabilities: [], knownModes: { maintenance } }, () => ({
    modes: { maintenance },
    ...joinParts({ counters: { pieces: facts.pieces }, signals }, storeReport(facts, now)),
  }));
}
