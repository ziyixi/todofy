/**
 * contracts/ops-v1 for money (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each a [[signals]] card of app.toml: access_not_configured (it stops every owner page),
 * maintenance_mode (a restore is unfinished, or an older backup came too late for one), ledger_stale (the daily
 * hand-over worked before and stopped), account_balance_stale (one or more historically active non-zero accounts stayed
 * unchanged for >= 20 days; counts & days only, never names or amounts), and the backup's and its second copy's
 * (backup.ts). No amount, merchant, account or count of transactions leaves the app: the only counters are the backup's
 * times.
 */
import { storeReport } from '@ziyixi/backup-kit/store';
import { accessSignals, causeMetrics, joinParts, type SignalFacts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { feedStale } from './ledger.ts';
import { DAY_MS } from './limits.ts';
import type { StateReport } from './state.ts';
import { SIGNALS } from './signals.ts';

export interface AppFacts extends StateReport {
  /** The settings that keep every owner request from being verified; none when it can be. */
  readonly accessProblems: readonly string[];
  /** The page's host, or null. */
  readonly host: string | null;
}

/**
 * `ledger_stale`, with why the last hand-over was refused and when that was (`last_failure_ms`, docs/service-catalog.md
 * `proof_hours`: the next one comes a day later). Days without any are one failure, which began with the first of them.
 */
function staleLedger({ feedTime, refusal }: AppFacts, now: number): SignalFacts<'ledger_stale'>[] {
  if (!feedStale(feedTime, now)) return [];
  const last = Math.max(refusal?.at ?? 0, feedTime + DAY_MS);
  return [statusSignal('ledger_stale', { ...causeMetrics([[refusal?.code, 1]]), last_failure_ms: last })];
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const maintenance = facts.restoring;
  const signals = [
    ...accessSignals(facts.accessProblems),
    ...staleLedger(facts, now),
    ...(facts.staleAccounts > 0
      ? [
          statusSignal('account_balance_stale', {
            stale_accounts: facts.staleAccounts,
            oldest_stale_days: facts.oldestStaleDays,
          }),
        ]
      : []),
  ];
  return writeStatus(
    { app: 'money', cards: SIGNALS, now, host: facts.host, capabilities: [], knownModes: { maintenance } },
    () => ({
      modes: { maintenance },
      ...joinParts({ signals }, storeReport(facts, now)),
    }),
  );
}
